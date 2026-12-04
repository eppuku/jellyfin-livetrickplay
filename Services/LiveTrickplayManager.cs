using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Text;
using Jellyfin.Plugin.LiveTrickplay.Configuration;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.LiveTrickplay.Services;

public sealed class LiveTrickplayStatus
{
    public Guid ItemId { get; init; }
    public int IntervalSeconds { get; init; }
    public int Width { get; init; }
    public int TotalFrames { get; init; }
    public int ReadyCount { get; init; }
    public bool IsComplete { get; init; }
    public bool IsGenerating { get; init; }
    public string Mode { get; init; } = "idle";
}

public sealed class LiveTrickplayManager : IDisposable
{
    private const string CompleteMarkerFile = ".complete";
    private const string LastAccessMarkerFile = ".lastaccess";

    private readonly ILogger<LiveTrickplayManager> _logger;
    private readonly ILibraryManager _libraryManager;
    private readonly IMediaSourceManager _mediaSourceManager;
    private readonly IMediaEncoder _mediaEncoder;
    private readonly IApplicationPaths _appPaths;
    private readonly IServerConfigurationManager _serverConfig;

    private readonly ConcurrentDictionary<Guid, ActiveJob> _activeJobs = new();
    private readonly SemaphoreSlim _evictionLock = new(1, 1);

    public LiveTrickplayManager(
        ILogger<LiveTrickplayManager> logger,
        ILibraryManager libraryManager,
        IMediaSourceManager mediaSourceManager,
        IMediaEncoder mediaEncoder,
        IApplicationPaths appPaths,
        IServerConfigurationManager serverConfig)
    {
        _logger = logger;
        _libraryManager = libraryManager;
        _mediaSourceManager = mediaSourceManager;
        _mediaEncoder = mediaEncoder;
        _appPaths = appPaths;
        _serverConfig = serverConfig;
    }

    private PluginConfiguration Config => Plugin.Instance?.Configuration ?? new PluginConfiguration();

    public string GetCacheRoot()
    {
        var custom = Config.CacheDirectory?.Trim();
        var root = !string.IsNullOrWhiteSpace(custom)
            ? custom
            : Path.Combine(_appPaths.CachePath, "livetrickplay");
        Directory.CreateDirectory(root);
        return root;
    }

    public string GetItemCacheDir(Guid itemId)
        => Path.Combine(GetCacheRoot(), itemId.ToString("N"));

    public string GetFramePath(Guid itemId, int frameIndex)
        => Path.Combine(GetItemCacheDir(itemId), $"{frameIndex:D5}.jpg");

    public bool IsItemComplete(Guid itemId)
        => File.Exists(Path.Combine(GetItemCacheDir(itemId), CompleteMarkerFile));

    public void TouchItemAccess(Guid itemId)
    {
        try
        {
            var dir = GetItemCacheDir(itemId);
            if (!Directory.Exists(dir)) return;
            var marker = Path.Combine(dir, LastAccessMarkerFile);
            File.WriteAllText(marker, DateTimeOffset.UtcNow.ToUnixTimeSeconds().ToString(CultureInfo.InvariantCulture));
        }
        catch
        {
            // Non-fatal
        }
    }

    public LiveTrickplayStatus GetStatus(Guid itemId)
    {
        var cfg = Config;
        var interval = Math.Max(2, cfg.IntervalSeconds);
        var item = _libraryManager.GetItemById(itemId);
        var durationSec = item?.RunTimeTicks.HasValue == true
            ? Math.Max(1, (int)Math.Ceiling(TimeSpan.FromTicks(item.RunTimeTicks.Value).TotalSeconds))
            : 0;
        var totalFrames = durationSec > 0 ? Math.Max(1, (int)Math.Ceiling((double)durationSec / interval)) : 0;

        var dir = GetItemCacheDir(itemId);
        var readyCount = 0;
        var isComplete = false;
        if (Directory.Exists(dir))
        {
            isComplete = File.Exists(Path.Combine(dir, CompleteMarkerFile));
            try
            {
                readyCount = Directory.EnumerateFiles(dir, "*.jpg").Count();
            }
            catch
            {
                readyCount = 0;
            }
        }

        var hasActive = _activeJobs.TryGetValue(itemId, out var job) && !job.Cts.IsCancellationRequested;
        var mode = isComplete ? "cached" : hasActive ? job!.Mode : "idle";

        return new LiveTrickplayStatus
        {
            ItemId = itemId,
            IntervalSeconds = interval,
            Width = Math.Clamp(cfg.ThumbnailWidth, 160, 640),
            TotalFrames = totalFrames,
            ReadyCount = readyCount,
            IsComplete = isComplete,
            IsGenerating = hasActive,
            Mode = mode
        };
    }

    public void NotifyPlaybackStarted(Guid itemId, string? mediaSourceId, double positionSeconds, string? explicitPath = null, IDictionary<string, string>? explicitHeaders = null)
    {
        var item = _libraryManager.GetItemById(itemId);
        if (item is not Video video) return;

        // If already complete, just touch LRU timestamp and return immediately.
        if (IsItemComplete(itemId))
        {
            TouchItemAccess(itemId);
            return;
        }

        // If a job is already running for this item, cancel any pending stop-grace timer.
        if (_activeJobs.TryGetValue(itemId, out var existing))
        {
            existing.IncrementWatchers();
            return;
        }

        var job = new ActiveJob(itemId, "resolving");
        if (!_activeJobs.TryAdd(itemId, job))
        {
            job.Dispose();
            if (_activeJobs.TryGetValue(itemId, out var raced))
            {
                raced.IncrementWatchers();
            }
            return;
        }

        _ = Task.Run(async () =>
        {
            try
            {
                var resolved = await ResolveInputSourceAsync(video, mediaSourceId, explicitPath, explicitHeaders, job.Cts.Token).ConfigureAwait(false);
                if (resolved is null)
                {
                    _logger.LogWarning(
                        "[LiveTrickplay] Could not resolve playable input for {ItemName} ({ItemId}), mediaSourceId={MediaSourceId}, explicitPath={ExplicitPath}, itemPath={ItemPath}",
                        video.Name,
                        itemId,
                        mediaSourceId ?? "<null>",
                        explicitPath ?? "<null>",
                        video.Path ?? "<null>");
                    return;
                }

                var cfg = Config;
                var thresholdBytes = (long)(Math.Max(1.0, cfg.RemuxSeekThresholdGB) * 1024 * 1024 * 1024);
                var useSparseSeek = resolved.SizeBytes >= thresholdBytes && resolved.DurationSeconds >= 60;
                var mode = useSparseSeek ? "sparse-remux" : "sequential";
                job.Mode = mode;

                _logger.LogInformation(
                    "[LiveTrickplay] Starting {Mode} generation for {ItemName} ({ItemId}), size={SizeMB:F0}MB, duration={Dur}s, startAt={Pos:F0}s",
                    mode,
                    video.Name,
                    itemId,
                    resolved.SizeBytes / (1024.0 * 1024.0),
                    resolved.DurationSeconds,
                    positionSeconds);

                var itemDir = GetItemCacheDir(itemId);
                Directory.CreateDirectory(itemDir);
                TouchItemAccess(itemId);

                if (useSparseSeek)
                {
                    await RunSparseSeekGenerationAsync(itemDir, resolved, positionSeconds, job.Cts.Token).ConfigureAwait(false);
                }
                else
                {
                    await RunSequentialGenerationAsync(itemDir, resolved, positionSeconds, job.Cts.Token).ConfigureAwait(false);
                }

                if (!job.Cts.IsCancellationRequested)
                {
                    var frameCount = Directory.EnumerateFiles(itemDir, "*.jpg").Count();
                    if (frameCount > 0)
                    {
                        await File.WriteAllTextAsync(
                            Path.Combine(itemDir, CompleteMarkerFile),
                            DateTimeOffset.UtcNow.ToString("O", CultureInfo.InvariantCulture),
                            CancellationToken.None).ConfigureAwait(false);
                        TouchItemAccess(itemId);
                        _logger.LogInformation("[LiveTrickplay] Completed {ItemName} ({ItemId}) with {Count} frames", video.Name, itemId, frameCount);
                        _ = EnforceCacheLimitAsync();
                    }
                    else
                    {
                        _logger.LogWarning("[LiveTrickplay] Finished {ItemName} ({ItemId}) with 0 frames generated", video.Name, itemId);
                    }
                }
            }
            catch (OperationCanceledException)
            {
                _logger.LogInformation("[LiveTrickplay] Cancelled generation for {ItemName} ({ItemId})", video.Name, itemId);
            }
            catch (Exception ex)
            {
                _logger.LogWarning(ex, "[LiveTrickplay] Generation failed for {ItemName} ({ItemId})", video.Name, itemId);
            }
            finally
            {
                _activeJobs.TryRemove(itemId, out _);
                job.Dispose();
            }
        });
    }

    public void NotifyPlaybackStopped(Guid itemId)
    {
        if (!_activeJobs.TryGetValue(itemId, out var job)) return;

        var remaining = job.DecrementWatchers();
        if (remaining > 0) return;

        var graceSec = Math.Clamp(Config.CancelGraceSeconds, 0, 300);
        job.ScheduleCancel(TimeSpan.FromSeconds(graceSec));
    }

    private async Task<ResolvedInput?> ResolveInputSourceAsync(Video video, string? mediaSourceId, string? explicitPath, IDictionary<string, string>? explicitHeaders, CancellationToken ct)
    {
        var durationSeconds = video.RunTimeTicks.HasValue
            ? (int)Math.Ceiling(TimeSpan.FromTicks(video.RunTimeTicks.Value).TotalSeconds)
            : 0;

        MediaSourceInfo? chosen = null;

        // 1. Query IMediaSourceManager (invokes Gelato and other IMediaSourceProvider plugins!)
        if (!string.IsNullOrWhiteSpace(mediaSourceId))
        {
            try
            {
                chosen = await _mediaSourceManager.GetMediaSource(video, mediaSourceId, liveStreamId: null, enablePathSubstitution: true, ct).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "[LiveTrickplay] GetMediaSource failed for {ItemId}/{MediaSourceId}", video.Id, mediaSourceId);
            }
        }

        if (chosen is null || !IsPlayablePath(chosen.Path))
        {
            try
            {
                var playbackSources = await _mediaSourceManager.GetPlaybackMediaSources(video, user: null, allowMediaProbe: false, enablePathSubstitution: true, ct).ConfigureAwait(false);
                if (playbackSources is not null && playbackSources.Count > 0)
                {
                    chosen = (!string.IsNullOrWhiteSpace(mediaSourceId)
                        ? playbackSources.FirstOrDefault(s => string.Equals(s.Id, mediaSourceId, StringComparison.OrdinalIgnoreCase))
                        : null)
                        ?? playbackSources.FirstOrDefault(s => IsPlayablePath(s.Path))
                        ?? chosen;
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "[LiveTrickplay] GetPlaybackMediaSources failed for {ItemId}", video.Id);
            }
        }

        if (chosen is null || !IsPlayablePath(chosen.Path))
        {
            try
            {
                var staticSources = _mediaSourceManager.GetStaticMediaSources(video, enablePathSubstitution: true, user: null);
                if (staticSources is not null && staticSources.Count > 0)
                {
                    chosen = (!string.IsNullOrWhiteSpace(mediaSourceId)
                        ? staticSources.FirstOrDefault(s => string.Equals(s.Id, mediaSourceId, StringComparison.OrdinalIgnoreCase))
                        : null)
                        ?? staticSources.FirstOrDefault(s => IsPlayablePath(s.Path))
                        ?? chosen;
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "[LiveTrickplay] GetStaticMediaSources failed for {ItemId}", video.Id);
            }
        }

        var path = IsPlayablePath(explicitPath)
            ? explicitPath
            : IsPlayablePath(chosen?.Path)
                ? chosen!.Path
                : video.Path;

        if (string.IsNullOrWhiteSpace(path)) return null;

        // Unwrap .strm files if present on disk
        if (path.EndsWith(".strm", StringComparison.OrdinalIgnoreCase) && File.Exists(path))
        {
            try
            {
                var line = File.ReadLines(path)
                    .Select(l => l.Trim())
                    .FirstOrDefault(l => !string.IsNullOrEmpty(l) && !l.StartsWith('#'));
                if (!string.IsNullOrWhiteSpace(line))
                {
                    path = line;
                }
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "[LiveTrickplay] Failed reading .strm {Path}", path);
            }
        }

        var isHttp = path.StartsWith("http://", StringComparison.OrdinalIgnoreCase)
            || path.StartsWith("https://", StringComparison.OrdinalIgnoreCase);

        if (!isHttp && !File.Exists(path))
        {
            return null;
        }

        var sizeBytes = chosen?.Size ?? 0;
        if (sizeBytes <= 0 && !isHttp && File.Exists(path))
        {
            try { sizeBytes = new FileInfo(path).Length; } catch { }
        }
        if (sizeBytes <= 0 && chosen?.Bitrate > 0 && durationSeconds > 0)
        {
            sizeBytes = (long)(chosen.Bitrate.Value / 8.0 * durationSeconds);
        }

        if (durationSeconds <= 0 && chosen?.RunTimeTicks.HasValue == true)
        {
            durationSeconds = (int)Math.Ceiling(TimeSpan.FromTicks(chosen.RunTimeTicks.Value).TotalSeconds);
        }

        var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        if (chosen?.RequiredHttpHeaders is not null)
        {
            foreach (var kv in chosen.RequiredHttpHeaders)
            {
                headers[kv.Key] = kv.Value;
            }
        }
        if (explicitHeaders is not null)
        {
            foreach (var kv in explicitHeaders)
            {
                headers[kv.Key] = kv.Value;
            }
        }

        return new ResolvedInput(path, isHttp, sizeBytes, durationSeconds, headers);
    }

    private static bool IsPlayablePath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        if (path.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ||
            path.StartsWith("https://", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }
        return File.Exists(path);
    }

    private async Task RunSequentialGenerationAsync(string itemDir, ResolvedInput input, double startPositionSeconds, CancellationToken ct)
    {
        var cfg = Config;
        var interval = Math.Max(2, cfg.IntervalSeconds);
        var width = Math.Clamp(cfg.ThumbnailWidth, 160, 640);
        var quality = Math.Clamp(cfg.JpegQuality, 2, 20);

        // Align resume start to interval boundary so frame indices match exact timestamps.
        var resumeIndex = startPositionSeconds >= interval * 3
            ? Math.Max(0, ((int)Math.Floor(startPositionSeconds / interval)) - 1)
            : 0;

        if (resumeIndex > 0)
        {
            // Pass 1: from current playback position to end (previews appear around user immediately)
            var startSec = resumeIndex * interval;
            await RunFfmpegSequentialPassAsync(itemDir, input, interval, width, quality, startSec, null, resumeIndex, ct).ConfigureAwait(false);

            // Pass 2: backfill 0 -> startSec
            ct.ThrowIfCancellationRequested();
            await RunFfmpegSequentialPassAsync(itemDir, input, interval, width, quality, 0, startSec, 0, ct).ConfigureAwait(false);
        }
        else
        {
            await RunFfmpegSequentialPassAsync(itemDir, input, interval, width, quality, 0, null, 0, ct).ConfigureAwait(false);
        }
    }

    private async Task RunFfmpegSequentialPassAsync(
        string itemDir,
        ResolvedInput input,
        int interval,
        int width,
        int quality,
        int startSec,
        int? durationSec,
        int startNumber,
        CancellationToken ct)
    {
        var tryHw = Config.HardwareAcceleration != HwAccelMode.None;
        var ok = await ExecuteSequentialOnceAsync(itemDir, input, interval, width, quality, startSec, durationSec, startNumber, useHwAccel: tryHw, ct).ConfigureAwait(false);

        // If hwaccel init failed (e.g. QSV/VAAPI device mismatch), transparently retry with software decode.
        if (!ok && tryHw && !ct.IsCancellationRequested)
        {
            _logger.LogInformation("[LiveTrickplay] Retrying sequential pass with software decode");
            await ExecuteSequentialOnceAsync(itemDir, input, interval, width, quality, startSec, durationSec, startNumber, useHwAccel: false, ct).ConfigureAwait(false);
        }
    }

    private async Task<bool> ExecuteSequentialOnceAsync(
        string itemDir,
        ResolvedInput input,
        int interval,
        int width,
        int quality,
        int startSec,
        int? durationSec,
        int startNumber,
        bool useHwAccel,
        CancellationToken ct)
    {
        var args = new List<string>
        {
            "-hide_banner",
            "-loglevel", "error",
            "-nostdin"
        };

        AppendHttpArgs(args, input);
        if (useHwAccel) AppendHwAccelArgs(args);

        args.Add("-skip_frame");
        args.Add("nokey");

        if (startSec > 0)
        {
            args.Add("-ss");
            args.Add(startSec.ToString(CultureInfo.InvariantCulture));
        }

        args.Add("-i");
        args.Add(input.Path);

        if (durationSec.HasValue && durationSec.Value > 0)
        {
            args.Add("-t");
            args.Add(durationSec.Value.ToString(CultureInfo.InvariantCulture));
        }

        args.Add("-an");
        args.Add("-sn");
        args.Add("-dn");
        args.Add("-vf");
        args.Add($"fps=1/{interval},scale={width}:-2:flags=fast_bilinear");
        args.Add("-q:v");
        args.Add(quality.ToString(CultureInfo.InvariantCulture));
        args.Add("-f");
        args.Add("image2");
        args.Add("-start_number");
        args.Add(startNumber.ToString(CultureInfo.InvariantCulture));
        args.Add(Path.Combine(itemDir, "%05d.jpg"));

        return await ExecuteFfmpegAsync(args, ct).ConfigureAwait(false);
    }

    private async Task RunSparseSeekGenerationAsync(string itemDir, ResolvedInput input, double startPositionSeconds, CancellationToken ct)
    {
        var cfg = Config;
        var interval = Math.Max(2, cfg.IntervalSeconds);
        var width = Math.Clamp(cfg.ThumbnailWidth, 160, 640);
        var quality = Math.Clamp(cfg.JpegQuality, 2, 20);
        var concurrency = Math.Clamp(cfg.RemuxSeekConcurrency, 1, 6);

        var totalFrames = Math.Max(1, (int)Math.Ceiling((double)input.DurationSeconds / interval));
        var startIndex = Math.Clamp((int)Math.Floor(startPositionSeconds / interval), 0, totalFrames - 1);

        // Prioritize frames from current playback position forward, then backfill earlier frames.
        var order = new List<int>(totalFrames);
        for (var i = startIndex; i < totalFrames; i++) order.Add(i);
        for (var i = startIndex - 1; i >= 0; i--) order.Add(i);

        using var sem = new SemaphoreSlim(concurrency, concurrency);
        var tasks = new List<Task>(order.Count);

        foreach (var frameIndex in order)
        {
            ct.ThrowIfCancellationRequested();
            var finalPath = Path.Combine(itemDir, $"{frameIndex:D5}.jpg");
            if (File.Exists(finalPath)) continue;

            await sem.WaitAsync(ct).ConfigureAwait(false);
            var idx = frameIndex;
            tasks.Add(Task.Run(async () =>
            {
                var tmpPath = Path.Combine(itemDir, $".tmp_{idx:D5}_{Guid.NewGuid():N}.jpg");
                try
                {
                    ct.ThrowIfCancellationRequested();
                    var ts = idx * interval;
                    var args = new List<string>
                    {
                        "-hide_banner",
                        "-loglevel", "error",
                        "-nostdin"
                    };

                    AppendHttpArgs(args, input);
                    AppendHwAccelArgs(args);

                    args.Add("-skip_frame");
                    args.Add("nokey");
                    args.Add("-ss");
                    args.Add(ts.ToString(CultureInfo.InvariantCulture));
                    args.Add("-i");
                    args.Add(input.Path);
                    args.Add("-an");
                    args.Add("-sn");
                    args.Add("-dn");
                    args.Add("-frames:v");
                    args.Add("1");
                    args.Add("-vf");
                    args.Add($"scale={width}:-2:flags=fast_bilinear");
                    args.Add("-q:v");
                    args.Add(quality.ToString(CultureInfo.InvariantCulture));
                    args.Add("-y");
                    args.Add(tmpPath);

                    await ExecuteFfmpegAsync(args, ct).ConfigureAwait(false);

                    if (File.Exists(tmpPath) && new FileInfo(tmpPath).Length > 256)
                    {
                        File.Move(tmpPath, finalPath, overwrite: true);
                    }
                }
                catch (OperationCanceledException)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "[LiveTrickplay] Sparse frame {Index} failed", idx);
                }
                finally
                {
                    try { if (File.Exists(tmpPath)) File.Delete(tmpPath); } catch { }
                    sem.Release();
                }
            }, ct));
        }

        await Task.WhenAll(tasks).ConfigureAwait(false);
    }

    private void AppendHttpArgs(List<string> args, ResolvedInput input)
    {
        if (!input.IsHttp) return;

        args.Add("-reconnect");
        args.Add("1");
        args.Add("-reconnect_streamed");
        args.Add("1");
        args.Add("-reconnect_delay_max");
        args.Add("5");

        if (input.Headers.Count > 0)
        {
            var sb = new StringBuilder();
            foreach (var kv in input.Headers)
            {
                sb.Append(kv.Key).Append(": ").Append(kv.Value).Append("\r\n");
            }
            args.Add("-headers");
            args.Add(sb.ToString());
        }
    }

    private void AppendHwAccelArgs(List<string> args)
    {
        var mode = Config.HardwareAcceleration;
        var vaapiDevice = "/dev/dri/renderD128";

        if (mode == HwAccelMode.Auto)
        {
            try
            {
                var enc = _serverConfig.GetEncodingOptions();
                if (!string.IsNullOrWhiteSpace(enc.VaapiDevice))
                {
                    vaapiDevice = enc.VaapiDevice;
                }

                var hwType = enc.HardwareAccelerationType.ToString();
                mode = hwType.ToLowerInvariant() switch
                {
                    "vaapi" => HwAccelMode.Vaapi,
                    "qsv" => HwAccelMode.Qsv,
                    "nvenc" => HwAccelMode.Nvenc,
                    _ => HwAccelMode.None
                };
            }
            catch
            {
                mode = HwAccelMode.None;
            }
        }

        switch (mode)
        {
            case HwAccelMode.Vaapi:
            case HwAccelMode.Qsv:
                // Use VAAPI decode directly (works on Intel iHD/QSV hosts without needing separate QSV init)
                args.Add("-hwaccel");
                args.Add("vaapi");
                args.Add("-hwaccel_device");
                args.Add(vaapiDevice);
                break;
            case HwAccelMode.Nvenc:
                args.Add("-hwaccel");
                args.Add("cuda");
                break;
        }
    }

    private async Task<bool> ExecuteFfmpegAsync(List<string> args, CancellationToken ct)
    {
        var ffmpegPath = _mediaEncoder.EncoderPath;
        if (string.IsNullOrWhiteSpace(ffmpegPath))
        {
            ffmpegPath = "ffmpeg";
        }

        var psi = new ProcessStartInfo
        {
            FileName = ffmpegPath,
            UseShellExecute = false,
            RedirectStandardOutput = false,
            RedirectStandardError = true,
            CreateNoWindow = true
        };

        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        using var proc = new Process { StartInfo = psi };
        proc.Start();

        var stderrTask = proc.StandardError.ReadToEndAsync(ct);

        using var reg = ct.Register(() =>
        {
            try
            {
                if (!proc.HasExited)
                {
                    proc.Kill(entireProcessTree: true);
                }
            }
            catch
            {
                // Ignore race on exit
            }
        });

        await proc.WaitForExitAsync(ct).ConfigureAwait(false);
        var stderr = await stderrTask.ConfigureAwait(false);

        if (proc.ExitCode != 0 && !ct.IsCancellationRequested)
        {
            _logger.LogWarning("[LiveTrickplay] ffmpeg exited {Code}: {Err}", proc.ExitCode, stderr.Trim());
            return false;
        }
        return true;
    }

    private async Task EnforceCacheLimitAsync()
    {
        var maxBytes = (long)Math.Max(128, Config.MaxCacheSizeMB) * 1024 * 1024;
        if (!await _evictionLock.WaitAsync(0).ConfigureAwait(false)) return;

        try
        {
            var root = GetCacheRoot();
            if (!Directory.Exists(root)) return;

            var entries = new List<(string Dir, long Size, DateTime LastAccess)>();
            long totalSize = 0;

            foreach (var dir in Directory.EnumerateDirectories(root))
            {
                // Never evict an actively generating item
                var name = Path.GetFileName(dir);
                if (Guid.TryParseExact(name, "N", out var gid) && _activeJobs.ContainsKey(gid))
                {
                    continue;
                }

                long dirSize = 0;
                try
                {
                    foreach (var file in Directory.EnumerateFiles(dir))
                    {
                        dirSize += new FileInfo(file).Length;
                    }
                }
                catch
                {
                    continue;
                }

                var marker = Path.Combine(dir, LastAccessMarkerFile);
                var lastAccess = File.Exists(marker)
                    ? File.GetLastWriteTimeUtc(marker)
                    : Directory.GetLastWriteTimeUtc(dir);

                entries.Add((dir, dirSize, lastAccess));
                totalSize += dirSize;
            }

            if (totalSize <= maxBytes) return;

            entries.Sort((a, b) => a.LastAccess.CompareTo(b.LastAccess));
            foreach (var entry in entries)
            {
                if (totalSize <= maxBytes) break;
                try
                {
                    Directory.Delete(entry.Dir, recursive: true);
                    totalSize -= entry.Size;
                    _logger.LogInformation("[LiveTrickplay] Evicted cached previews {Dir} ({SizeMB:F1} MB)", entry.Dir, entry.Size / (1024.0 * 1024.0));
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "[LiveTrickplay] Failed evicting {Dir}", entry.Dir);
                }
            }
        }
        finally
        {
            _evictionLock.Release();
        }
    }

    public void Dispose()
    {
        foreach (var kv in _activeJobs)
        {
            kv.Value.Cts.Cancel();
            kv.Value.Dispose();
        }
        _activeJobs.Clear();
        _evictionLock.Dispose();
    }

    private sealed record ResolvedInput(
        string Path,
        bool IsHttp,
        long SizeBytes,
        int DurationSeconds,
        Dictionary<string, string> Headers);

    private sealed class ActiveJob : IDisposable
    {
        private readonly object _lock = new();
        private int _watchers = 1;
        private Timer? _cancelTimer;

        public ActiveJob(Guid itemId, string mode)
        {
            ItemId = itemId;
            Mode = mode;
        }

        public Guid ItemId { get; }
        public string Mode { get; set; }
        public CancellationTokenSource Cts { get; } = new();

        public void IncrementWatchers()
        {
            lock (_lock)
            {
                _watchers++;
                _cancelTimer?.Dispose();
                _cancelTimer = null;
            }
        }

        public int DecrementWatchers()
        {
            lock (_lock)
            {
                _watchers = Math.Max(0, _watchers - 1);
                return _watchers;
            }
        }

        public void ScheduleCancel(TimeSpan grace)
        {
            lock (_lock)
            {
                if (_watchers > 0) return;
                _cancelTimer?.Dispose();
                if (grace <= TimeSpan.Zero)
                {
                    try { Cts.Cancel(); } catch { }
                    return;
                }
                _cancelTimer = new Timer(_ =>
                {
                    lock (_lock)
                    {
                        if (_watchers == 0)
                        {
                            try { Cts.Cancel(); } catch { }
                        }
                    }
                }, null, grace, Timeout.InfiniteTimeSpan);
            }
        }

        public void Dispose()
        {
            lock (_lock)
            {
                _cancelTimer?.Dispose();
                _cancelTimer = null;
            }
            Cts.Dispose();
        }
    }
}
