using System.IO;

namespace PackageDownloader.Services;

/// <summary>Переносимая сборка использует свой Node.js и не зависит от PATH сервера.</summary>
internal static class NodeRuntime
{
    public static string ExecutablePath
    {
        get
        {
            var bundled = Path.Combine(AppContext.BaseDirectory, "Runtime", "node.exe");
            return File.Exists(bundled) ? bundled : "node.exe";
        }
    }
}
