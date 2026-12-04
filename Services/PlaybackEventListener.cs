using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.LiveTrickplay.Services;

public sealed class PlaybackEventListener : IHostedService
{
    private readonly ISessionManager _sessionManager;
    private readonly LiveTrickplayManager _manager;
    private readonly ILogger<PlaybackEventListener> _logger;

    public PlaybackEventListener(
        ISessionManager sessionManager,
        LiveTrickplayManager manager,
        ILogger<PlaybackEventListener> logger)
    {
        _sessionManager = sessionManager;
        _manager = manager;
        _logger = logger;
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart += OnPlaybackStart;
        _sessionManager.PlaybackStopped += OnPlaybackStopped;
        JsInjectorRegistrar.RegisterWithRetry(_logger);
        _logger.LogInformation("[LiveTrickplay] Playback listener attached");
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _sessionManager.PlaybackStart -= OnPlaybackStart;
        _sessionManager.PlaybackStopped -= OnPlaybackStopped;
        return Task.CompletedTask;
    }

    private void OnPlaybackStart(object? sender, PlaybackProgressEventArgs e)
    {
        if (Plugin.Instance?.Configuration.EnableOnPlaybackStart == false) return;
        if (e.Item is null) return;

        var posSeconds = e.PlaybackPositionTicks.HasValue
            ? TimeSpan.FromTicks(e.PlaybackPositionTicks.Value).TotalSeconds
            : 0;

        var mediaSourceId = e.MediaSourceId ?? e.Session?.PlayState?.MediaSourceId;
        var activeSource = e.MediaInfo?.MediaSources?.FirstOrDefault(s =>
            string.IsNullOrWhiteSpace(mediaSourceId) ||
            string.Equals(s.Id, mediaSourceId, StringComparison.OrdinalIgnoreCase));
        var explicitPath = activeSource?.Path ?? e.MediaInfo?.Path;
        var explicitHeaders = activeSource?.RequiredHttpHeaders;

        _manager.NotifyPlaybackStarted(e.Item.Id, mediaSourceId, posSeconds, explicitPath, explicitHeaders);
    }

    private void OnPlaybackStopped(object? sender, PlaybackStopEventArgs e)
    {
        if (e.Item is null) return;
        _manager.NotifyPlaybackStopped(e.Item.Id);
    }
}
