using System.ComponentModel.DataAnnotations;
using System.Net.Mime;
using Jellyfin.Plugin.LiveTrickplay.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.LiveTrickplay.Api;

[ApiController]
[Route("LiveTrickplay")]
public class LiveTrickplayController : ControllerBase
{
    private readonly LiveTrickplayManager _manager;

    public LiveTrickplayController(LiveTrickplayManager manager)
    {
        _manager = manager;
    }

    /// <summary>
    /// Returns live generation status and metadata for an item's trickplay cache.
    /// </summary>
    [HttpGet("{itemId}/Info")]
    [Authorize]
    [ProducesResponseType(StatusCodes.Status200OK)]
    [Produces(MediaTypeNames.Application.Json)]
    public ActionResult<LiveTrickplayStatus> GetInfo([FromRoute, Required] Guid itemId)
    {
        _manager.TouchItemAccess(itemId);
        return Ok(_manager.GetStatus(itemId));
    }

    /// <summary>
    /// Ensures on-demand generation has started for an item (safe to call repeatedly; deduplicated per item).
    /// </summary>
    [HttpPost("{itemId}/Start")]
    [Authorize]
    [ProducesResponseType(StatusCodes.Status200OK)]
    [Produces(MediaTypeNames.Application.Json)]
    public ActionResult<LiveTrickplayStatus> Start(
        [FromRoute, Required] Guid itemId,
        [FromQuery] string? mediaSourceId = null,
        [FromQuery] double positionSeconds = 0)
    {
        _manager.NotifyPlaybackStarted(itemId, mediaSourceId, positionSeconds);
        return Ok(_manager.GetStatus(itemId));
    }

    /// <summary>
    /// Serves a single progressive JPEG preview frame if it has been generated on disk.
    /// Returns 404 while FFmpeg has not yet reached this frame index.
    /// </summary>
    [HttpGet("{itemId}/Frame/{index:int}.jpg")]
    [ProducesResponseType(StatusCodes.Status200OK)]
    [ProducesResponseType(StatusCodes.Status404NotFound)]
    [Produces("image/jpeg")]
    public async Task<ActionResult> GetFrame(
        [FromRoute, Required] Guid itemId,
        [FromRoute, Required] int index,
        CancellationToken cancellationToken)
    {
        if (index < 0 || index > 100000)
        {
            return NotFound();
        }

        var path = _manager.GetFramePath(itemId, index);
        if (!System.IO.File.Exists(path))
        {
            Response.Headers.CacheControl = "no-store";
            return NotFound();
        }

        try
        {
            var info = new FileInfo(path);
            if (info.Length <= 256)
            {
                Response.Headers.CacheControl = "no-store";
                return NotFound();
            }

            // Read into memory with FileShare.ReadWrite so we never lock against an active writer
            await using var fs = new FileStream(
                path,
                FileMode.Open,
                FileAccess.Read,
                FileShare.ReadWrite,
                bufferSize: 16384,
                useAsync: true);
            using var ms = new MemoryStream((int)info.Length);
            await fs.CopyToAsync(ms, cancellationToken).ConfigureAwait(false);
            Response.Headers.CacheControl = "public, max-age=86400, immutable";
            return File(ms.ToArray(), "image/jpeg");
        }
        catch (OperationCanceledException)
        {
            return new EmptyResult();
        }
        catch
        {
            Response.Headers.CacheControl = "no-store";
            return NotFound();
        }
    }
}
