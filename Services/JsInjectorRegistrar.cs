using System.Reflection;
using System.Runtime.Loader;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.LiveTrickplay.Services;

public static class JsInjectorRegistrar
{
    private const string EmbeddedScriptResource = "Jellyfin.Plugin.LiveTrickplay.Web.live-trickplay.js";

    public static void RegisterWithRetry(ILogger logger)
    {
        if (TryRegister(logger)) return;

        _ = Task.Run(async () =>
        {
            await Task.Delay(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            TryRegister(logger);
        });
    }

    public static bool TryRegister(ILogger logger)
    {
        try
        {
            var plugin = Plugin.Instance;
            if (plugin is null) return false;

            var scriptContent = ReadEmbeddedScript();
            if (string.IsNullOrWhiteSpace(scriptContent))
            {
                logger.LogWarning("[LiveTrickplay] Embedded client script resource not found: {Res}", EmbeddedScriptResource);
                return false;
            }

            var jsInjectorAssembly = AssemblyLoadContext.All
                .SelectMany(ctx => ctx.Assemblies)
                .FirstOrDefault(a => a.FullName?.Contains("Jellyfin.Plugin.JavaScriptInjector", StringComparison.OrdinalIgnoreCase) == true);

            if (jsInjectorAssembly is null)
            {
                logger.LogInformation("[LiveTrickplay] JavaScript Injector plugin not found; skipping automatic script registration.");
                return false;
            }

            var pluginInterfaceType = jsInjectorAssembly.GetType("Jellyfin.Plugin.JavaScriptInjector.PluginInterface");
            var registerMethod = pluginInterfaceType?.GetMethod("RegisterScript", BindingFlags.Public | BindingFlags.Static);
            if (registerMethod is null)
            {
                logger.LogWarning("[LiveTrickplay] JavaScript Injector PluginInterface.RegisterScript method not found.");
                return false;
            }

            var paramType = registerMethod.GetParameters().FirstOrDefault()?.ParameterType;
            var parseMethod = paramType?.GetMethod("Parse", BindingFlags.Public | BindingFlags.Static, [typeof(string)]);
            if (parseMethod is null)
            {
                logger.LogWarning("[LiveTrickplay] Could not locate Parse(string) on RegisterScript parameter type {Type}.", paramType?.FullName);
                return false;
            }

            var payloadJson = JsonSerializer.Serialize(new
            {
                id = $"{plugin.Id}-seekbar-preview",
                name = "LiveTrickplay Seekbar Preview",
                script = scriptContent,
                enabled = true,
                requiresAuthentication = true,
                pluginId = plugin.Id.ToString(),
                pluginName = plugin.Name,
                pluginVersion = plugin.Version.ToString()
            });

            var jObjectArg = parseMethod.Invoke(null, [payloadJson]);
            var result = registerMethod.Invoke(null, [jObjectArg]);

            if (result is bool ok && ok)
            {
                logger.LogInformation("[LiveTrickplay] Registered seekbar preview script with JavaScript Injector.");
                return true;
            }

            logger.LogWarning("[LiveTrickplay] JavaScript Injector RegisterScript returned {Result}.", result);
            return false;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "[LiveTrickplay] Failed to register script with JavaScript Injector.");
            return false;
        }
    }

    private static string? ReadEmbeddedScript()
    {
        var assembly = Assembly.GetExecutingAssembly();
        using var stream = assembly.GetManifestResourceStream(EmbeddedScriptResource);
        if (stream is null) return null;
        using var reader = new StreamReader(stream);
        return reader.ReadToEnd();
    }
}
