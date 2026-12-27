using System;
using System.Reflection;
using System.Runtime.InteropServices;
using MediaBrowser.Common.Plugins;

[assembly: Guid("ff87ac5e-c02d-46ed-896f-f8bf2e3bf204")]
#if UPDATE
[assembly: AssemblyVersion("2.0.0.0")]
#else
[assembly: AssemblyVersion("1.0.0.0")]
#endif

namespace PackageFixture
{
    public sealed class Plugin : BasePlugin
    {
        public override string Name => "PackageFixture";
        public override Guid Id => new Guid("ff87ac5e-c02d-46ed-896f-f8bf2e3bf204");
        public override string Description => "Disposable Jellyfin package integration fixture";
    }
}
