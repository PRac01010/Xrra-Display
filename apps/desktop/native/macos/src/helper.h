#import <Foundation/Foundation.h>
#import <unistd.h>

/// Writes one JSON object and a newline to stdout. Safe from any thread.
void Emit(NSDictionary *message);

/// Delivers each JSON line from stdin on `queue`, then calls `onEnd` once at end of file.
void ReadMessages(dispatch_queue_t queue, void (^onMessage)(NSDictionary *message), dispatch_block_t onEnd);

/// Seconds since boot, not counting sleep.
double Uptime(void);

/// 0, NO or nil when the field is missing or has another type.
double Number(NSDictionary *message, NSString *field);
BOOL Flag(NSDictionary *message, NSString *field);
NSString *String(NSDictionary *message, NSString *field);

/// The first private class or method this macOS does not have, or nil.
NSString *MissingDisplayAPI(void);
/// Every online display as macOS reports it.
NSArray<NSDictionary *> *DescribeDisplays(void);

int RunDisplay(void);
int RunInput(void);
