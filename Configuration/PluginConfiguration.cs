using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.LiveTrickplay.Configuration;

public enum HwAccelMode
{
    Auto = 0,
    None = 1,
    Vaapi = 2,
    Qsv = 3,
    Nvenc = 4
}

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>
    /// Optional custom directory for thumbnail cache (e.g. /mnt/data/jellyfin-trickplay).
    /// When empty, defaults to Jellyfin's CachePath/livetrickplay.
    /// </summary>
    public string CacheDirectory { get; set; } = string.Empty;

    /// <summary>
    /// Maximum total cache size in MB before oldest-accessed items are evicted.
    /// </summary>
    public int MaxCacheSizeMB { get; set; } = 2048;

    /// <summary>
    /// Seconds between extracted preview frames.
    /// </summary>
    public int IntervalSeconds { get; set; } = 10;

    /// <summary>
    /// Output thumbnail width in pixels (height scales automatically).
    /// </summary>
    public int ThumbnailWidth { get; set; } = 320;

    /// <summary>
    /// FFmpeg MJPEG quality (2 = highest quality/largest, 31 = lowest; 7 is ~5-7 KB/frame).
    /// </summary>
    public int JpegQuality { get; set; } = 7;

    /// <summary>
    /// Files at or above this size (in GB) use sparse HTTP byte-range seeking instead of sequential reading.
    /// </summary>
    public double RemuxSeekThresholdGB { get; set; } = 20.0;

    /// <summary>
    /// Concurrent FFmpeg seek workers for large Remux files (keep low, e.g. 2-3, to stay gentle on remote/debrid CDNs).
    /// </summary>
    public int RemuxSeekConcurrency { get; set; } = 3;

    /// <summary>
    /// Hardware acceleration mode for decoding keyframes.
    /// </summary>
    public HwAccelMode HardwareAcceleration { get; set; } = HwAccelMode.Auto;

    /// <summary>
    /// Seconds to wait after playback stops before cancelling an in-progress generation job.
    /// </summary>
    public int CancelGraceSeconds { get; set; } = 15;

    /// <summary>
    /// Automatically start generating previews when playback starts.
    /// </summary>
    public bool EnableOnPlaybackStart { get; set; } = true;
}
