#import "TVDanmakuVM.h"
#include "../cpp/DanmakuVM.h"

@implementation TVDanmakuVM {
    std::unique_ptr<mediamanager::DanmakuVM> _vm;
}

- (instancetype)initWithProgram:(NSData *)program error:(NSError **)error {
    if ((self = [super init])) {
        try {
            _vm = std::make_unique<mediamanager::DanmakuVM>(std::string((const char *)program.bytes, program.length));
        } catch (const std::exception &) {
            if (error) *error = [NSError errorWithDomain:@"TVDanmaku" code:1 userInfo:nil];
            return nil;
        }
    }
    return self;
}

- (NSString *)exchange:(NSString *)message error:(NSError **)error {
    try {
        auto output = _vm->exchange(message.UTF8String);
        return [[NSString alloc] initWithBytes:output.data() length:output.size() encoding:NSUTF8StringEncoding];
    } catch (const std::exception &) {
        if (error) *error = [NSError errorWithDomain:@"TVDanmaku" code:2 userInfo:nil];
        return nil;
    }
}
@end
