#import <AppKit/AppKit.h>
#import <objc/runtime.h>
#include <stdbool.h>

// AppKit sends Dock and system quit requests directly to the app delegate.
// Keep Tauri's delegate and add the optional method it does not implement.
// Returns true when exit is already authorized and may proceed immediately.
static bool (*requestQuit)(void);
static bool waitingForReply;

static NSApplicationTerminateReply shouldTerminate(__unused id receiver, __unused SEL selector, __unused NSApplication *app) {
    if (requestQuit()) return NSTerminateNow;
    waitingForReply = true;
    return NSTerminateLater;
}

bool agentmesh_install_system_quit(bool (*callback)(void)) {
    id<NSApplicationDelegate> delegate = NSApp.delegate;
    SEL selector = @selector(applicationShouldTerminate:);
    if (!delegate || [delegate respondsToSelector:selector]) return false;
    struct objc_method_description method = protocol_getMethodDescription(@protocol(NSApplicationDelegate), selector, NO, YES);
    if (!method.types || !class_addMethod([delegate class], selector, (IMP)shouldTerminate, method.types)) return false;
    requestQuit = callback;
    return true;
}

// Both the delegate and replies run on the main thread.
bool agentmesh_reply_to_system_quit(bool allow) {
    if (!waitingForReply) return false;
    waitingForReply = false;
    [NSApp replyToApplicationShouldTerminate:allow];
    return true;
}
