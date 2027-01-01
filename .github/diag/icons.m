// Temporary: the call in which Chrome hung. Does the service for the icons of programs answer?
#import <AppKit/AppKit.h>
int main(void) {
  @autoreleasepool {
    alarm(15);
    NSDate *t = NSDate.date;
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    NSArray *all = [NSSharingService sharingServicesForItems:@[ [NSURL URLWithString:@"https://example.com"] ]];
    for (NSSharingService *s in all) [s.image TIFFRepresentation];
    printf("%lu services with icons after %.0f ms\n", all.count, -t.timeIntervalSinceNow * 1000);
  }
  return 0;
}
