#import <Foundation/Foundation.h>
#import <UserNotifications/UserNotifications.h>
#include <stdbool.h>

// Posts one system notification for a member waiting on the person. The first call asks macOS for
// permission; if it is refused, nothing is shown and the Dock badge and bounce still tell the person.
bool agentmesh_post_notification(const char *identifier, const char *title, const char *body) {
    if (!identifier || !title || !body) return false;
    // UserNotifications needs a real app bundle; a bare binary (development) would throw.
    NSBundle *bundle = NSBundle.mainBundle;
    if (!bundle.bundleIdentifier || ![bundle.bundlePath hasSuffix:@".app"]) return false;
    NSString *requestId = [NSString stringWithUTF8String:identifier];
    NSString *heading = [NSString stringWithUTF8String:title];
    NSString *text = [NSString stringWithUTF8String:body];
    if (!requestId || !heading || !text) return false;
    @try {
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center requestAuthorizationWithOptions:(UNAuthorizationOptionAlert | UNAuthorizationOptionSound)
                              completionHandler:^(BOOL granted, __unused NSError *error) {
            if (!granted) return;
            UNMutableNotificationContent *content = [[[UNMutableNotificationContent alloc] init] autorelease];
            content.title = heading;
            content.body = text;
            content.sound = UNNotificationSound.defaultSound;
            UNNotificationRequest *request = [UNNotificationRequest requestWithIdentifier:requestId content:content trigger:nil];
            [center addNotificationRequest:request withCompletionHandler:nil];
        }];
        return true;
    } @catch (__unused NSException *exception) {
        return false;
    }
}

// Updates the Dock badge. The system only accepts this when the app bundle is properly signed.
void agentmesh_set_badge_count(long count) {
    NSBundle *bundle = NSBundle.mainBundle;
    if (!bundle.bundleIdentifier || ![bundle.bundlePath hasSuffix:@".app"]) return;
    @try {
        UNUserNotificationCenter *center = UNUserNotificationCenter.currentNotificationCenter;
        [center requestAuthorizationWithOptions:(UNAuthorizationOptionBadge)
                              completionHandler:^(BOOL granted, __unused NSError *error) {
            if (!granted) return;
            [center setBadgeCount:(NSInteger)count withCompletionHandler:nil];
        }];
    } @catch (__unused NSException *exception) {
    }
}
