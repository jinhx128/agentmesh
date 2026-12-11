#import <AppKit/AppKit.h>
#include <stdbool.h>

// The Dock tile comes from LaunchServices' cached copy of the bundle icon, so a
// freshly replaced resource can keep showing the old artwork until that cache
// is rebuilt. Setting NSApp's icon from the bundled file at launch makes the
// Dock and the app switcher follow the artwork that actually shipped.
static NSImage *dockIcon;

bool agentmesh_apply_dock_icon(const char *path) {
    if (!path) return false;
    NSImage *image = [[NSImage alloc] initWithContentsOfFile:[NSString stringWithUTF8String:path]];
    if (!image) return false;
    image.size = NSMakeSize(256, 256);
    dockIcon = image;
    [NSApp setApplicationIconImage:image];
    return true;
}
