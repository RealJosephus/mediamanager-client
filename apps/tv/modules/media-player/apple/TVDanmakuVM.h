#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN
@interface TVDanmakuVM : NSObject
- (nullable instancetype)initWithProgram:(NSData *)program error:(NSError **)error;
- (nullable NSString *)exchange:(NSString *)message error:(NSError **)error;
@end
NS_ASSUME_NONNULL_END
