// Called only on Tauri's blocking workers. ScreenCaptureKit delivers on its
// own queues, so permission dialogs and callbacks never wait on the UI thread.
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreImage/CoreImage.h>
#import <AudioToolbox/AudioToolbox.h>
#import <ImageIO/ImageIO.h>
#import <dlfcn.h>
#import <stdbool.h>

static void *owned(id value) { return (__bridge_retained void *)value; }
void oc_screen_release(void *value) { if (value) CFRelease(value); }
const uint8_t *oc_screen_bytes(void *value, size_t *length) {
    NSData *data = (__bridge NSData *)value;
    *length = data.length;
    return data.bytes;
}
bool oc_screen_audio_available(void) {
    if (@available(macOS 13.0, *)) return true;
    return false;
}
void *oc_screen_list(int *code) {
    @autoreleasepool {
        if (@available(macOS 12.3, *)) {
            if (!CGPreflightScreenCaptureAccess() && !CGRequestScreenCaptureAccess()) {
                *code = 1;
                return NULL;
            }
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block SCShareableContent *content = nil;
            [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
                completionHandler:^(SCShareableContent *result, NSError *error) {
                    content = result;
                    dispatch_semaphore_signal(done);
                }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 8 * NSEC_PER_SEC)) || !content) return NULL;
            NSMutableArray *items = [NSMutableArray arrayWithArray:content.displays];
            for (SCWindow *window in content.windows) {
                if (window.windowLayer == 0 && window.frame.size.width > 0 && window.frame.size.height > 0
                    && (window.title.length || window.owningApplication.applicationName.length)) [items addObject:window];
            }
            return owned([items copy]);
        }
        *code = 2;
        return NULL;
    }
}
void *oc_screen_rows(void *list) {
    @autoreleasepool {
        NSMutableArray *rows = [NSMutableArray array];
        for (id item in (__bridge NSArray *)list) {
            BOOL monitor = [item isKindOfClass:SCDisplay.class];
            SCWindow *window = monitor ? nil : item;
            NSString *title = monitor ? [NSString stringWithFormat:@"Display %lu", (unsigned long)rows.count + 1]
                : (window.title.length ? window.title : window.owningApplication.applicationName);
            [rows addObject:@{@"id": @(rows.count).stringValue, @"kind": monitor ? @"screen" : @"window",
                @"title": title, @"thumbnail": NSNull.null, @"audioLabel": @""}];
        }
        return owned([NSJSONSerialization dataWithJSONObject:rows options:0 error:NULL]);
    }
}
static id itemAt(void *list, size_t index) {
    NSArray *items = (__bridge NSArray *)list;
    return index < items.count ? items[index] : nil;
}
static SCContentFilter *filterFor(id item) {
    if ([item isKindOfClass:SCDisplay.class])
        return [[SCContentFilter alloc] initWithDisplay:item excludingWindows:@[]];
    return [[SCContentFilter alloc] initWithDesktopIndependentWindow:item];
}
static CGSize sizeFor(id item, SCContentFilter *filter) {
    if (@available(macOS 14.0, *)) {
        CGSize size = filter.contentRect.size;
        return CGSizeMake(size.width * filter.pointPixelScale, size.height * filter.pointPixelScale);
    }
    if ([item isKindOfClass:SCDisplay.class]) {
        SCDisplay *display = item;
        return CGSizeMake(CGDisplayPixelsWide(display.displayID), CGDisplayPixelsHigh(display.displayID));
    }
    return ((SCWindow *)item).frame.size;
}
static void configure(SCStreamConfiguration *config, CGSize source, uint32_t w, uint32_t h, uint32_t fps) {
    CGFloat scale = MIN(1, MIN(8192 / MAX(source.width, 1), 8192 / MAX(source.height, 1)));
    if (w && h) scale = MIN(scale, MIN(w / MAX(source.width, 1), h / MAX(source.height, 1)));
    config.width = MAX(2, floor(source.width * scale / 2) * 2);
    config.height = MAX(2, floor(source.height * scale / 2) * 2);
    config.minimumFrameInterval = CMTimeMake(1, MAX(1, MIN(fps, 120)));
}
static NSData *png(CGImageRef image) {
    if (!image) return nil;
    NSMutableData *data = [NSMutableData data];
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)data, CFSTR("public.png"), 1, NULL);
    if (!dest) return nil;
    CGImageDestinationAddImage(dest, image, NULL);
    BOOL ok = CGImageDestinationFinalize(dest);
    CFRelease(dest);
    return ok ? data : nil;
}

@interface OCShare : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic, strong) SCStream *stream;
@property(nonatomic, strong) SCStreamConfiguration *config;
@property(nonatomic) CGSize sourceSize;
@property(nonatomic, strong) NSCondition *condition;
@property(nonatomic, strong) CIContext *context;
@property(nonatomic, strong) CIImage *image;
@property(nonatomic, strong) NSMutableData *sound;
@property(nonatomic) BOOL ended;
@property(nonatomic) NSTimeInterval lastRead;
- (void)finish;
@end
@implementation OCShare
- (instancetype)init {
    if ((self = [super init])) {
        _condition = [NSCondition new];
        _context = [CIContext contextWithOptions:@{kCIContextCacheIntermediates: @NO}];
        _sound = [NSMutableData data];
        _lastRead = NSProcessInfo.processInfo.systemUptime;
    }
    return self;
}
- (void)finish {
    @synchronized(self) {
        SCStream *stream = self.stream;
        self.stream = nil;
        [self.condition lock];
        BOOL stop = !self.ended;
        self.ended = YES;
        self.image = nil;
        self.sound.length = 0;
        [self.condition broadcast];
        [self.condition unlock];
        if (stop) [stream stopCaptureWithCompletionHandler:^(NSError *error) {}];
    }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
    [self.condition lock];
    self.ended = YES;
    [self.condition broadcast];
    [self.condition unlock];
}
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
    if (!CMSampleBufferDataIsReady(sample)) return;
    if (type == SCStreamOutputTypeScreen) {
        CVImageBufferRef pixels = CMSampleBufferGetImageBuffer(sample);
        if (!pixels) return;
        CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
        NSDictionary *info = [(__bridge NSArray *)attachments firstObject];
        if (info && [info[SCStreamFrameInfoStatus] integerValue] != SCFrameStatusComplete) return;
        [self.condition lock];
        self.image = [CIImage imageWithCVPixelBuffer:pixels];
        [self.condition signal];
        [self.condition unlock];
    } else if (@available(macOS 13.0, *)) {
        if (type != SCStreamOutputTypeAudio) return;
        const AudioStreamBasicDescription *fmt = CMAudioFormatDescriptionGetStreamBasicDescription(CMSampleBufferGetFormatDescription(sample));
        if (!fmt || fmt->mChannelsPerFrame != 2 || fmt->mBitsPerChannel != 32 || !(fmt->mFormatFlags & kAudioFormatFlagIsFloat)) return;
        const CMItemCount frames = CMSampleBufferGetNumSamples(sample);
        if (frames < 1 || frames > 12000) return;
        size_t count = (size_t)frames;
        struct { AudioBufferList list; AudioBuffer second; } storage = {0};
        CMBlockBufferRef retained = NULL;
        if (CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(sample, NULL, &storage.list, sizeof(storage),
                NULL, NULL, kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &retained) != noErr) return;
        NSMutableData *chunk = nil;
        AudioBuffer *buffers = storage.list.mBuffers;
        if (storage.list.mNumberBuffers == 2 && buffers[0].mDataByteSize >= count*4 && buffers[1].mDataByteSize >= count*4) {
            chunk = [NSMutableData dataWithLength:count*8];
            float *out = chunk.mutableBytes;
            const float *left = buffers[0].mData, *right = buffers[1].mData;
            for (size_t i = 0; i < count; ++i) { out[i*2] = left[i]; out[i*2+1] = right[i]; }
        } else if (storage.list.mNumberBuffers == 1 && buffers[0].mDataByteSize >= count*8) {
            chunk = [NSMutableData dataWithBytes:buffers[0].mData length:count*8];
        }
        if (retained) CFRelease(retained);
        if (chunk) {
            [self.condition lock];
            if (self.sound.length + chunk.length > 48000*8/4) self.sound.length = 0;
            [self.sound appendData:chunk];
            [self.condition signal];
            [self.condition unlock];
        }
    }
}
@end

static OCShare *start(id item, uint32_t w, uint32_t h, uint32_t fps, bool audio) {
    OCShare *capture = [OCShare new];
    SCContentFilter *filter = filterFor(item);
    capture.sourceSize = sizeFor(item, filter);
    SCStreamConfiguration *config = [SCStreamConfiguration new];
    configure(config, capture.sourceSize, w, h, fps);
    config.pixelFormat = kCVPixelFormatType_32BGRA;
    config.queueDepth = 3;
    if (@available(macOS 13.0, *)) {
        config.capturesAudio = audio;
        config.excludesCurrentProcessAudio = YES;
        config.sampleRate = 48000;
        config.channelCount = 2;
    }
    capture.config = config;
    capture.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:capture];
    dispatch_queue_t queue = dispatch_queue_create("dev.owncord.screen", DISPATCH_QUEUE_SERIAL);
    if (![capture.stream addStreamOutput:capture type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:NULL]) return nil;
    if (@available(macOS 13.0, *)) {
        if (audio && ![capture.stream addStreamOutput:capture type:SCStreamOutputTypeAudio sampleHandlerQueue:queue error:NULL]) {
            [capture finish];
            return nil;
        }
    }
    dispatch_semaphore_t done = dispatch_semaphore_create(0);
    __block BOOL ok = NO;
    [capture.stream startCaptureWithCompletionHandler:^(NSError *error) {
        ok = error == nil;
        dispatch_semaphore_signal(done);
    }];
    if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, 5*NSEC_PER_SEC)) || !ok) {
        [capture finish];
        return nil;
    }
    return capture;
}
static void checkReader(OCShare *capture) {
    __weak OCShare *weak = capture;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 10*NSEC_PER_SEC), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
        OCShare *current = weak;
        if (!current) return;
        [current.condition lock];
        BOOL ended = current.ended;
        BOOL expired = NSProcessInfo.processInfo.systemUptime - current.lastRead >= 10;
        [current.condition unlock];
        if (expired) [current finish];
        else if (!ended) checkReader(current);
    });
}
void *oc_screen_open(void *list, size_t index, uint32_t w, uint32_t h, uint32_t fps, bool audio, int *code) {
    @autoreleasepool {
        id item = itemAt(list, index);
        if (!item) { *code = 3; return NULL; }
        OCShare *capture = start(item, w, h, fps, audio);
        if (!capture) { *code = CGPreflightScreenCaptureAccess() ? 3 : 1; return NULL; }
        checkReader(capture);
        return owned(capture);
    }
}
void oc_screen_stop(void *stream) { @autoreleasepool { [(__bridge OCShare *)stream finish]; } }
// The public Quartz snapshot API is available on 12.3–13 and absent from
// newer deployment targets. A thumbnail never needs a running SCStream.
static NSData *legacyPreview(id item) {
    typedef CGImageRef (*Snapshot)(CGRect, CGWindowListOption, CGWindowID, CGWindowImageOption);
    Snapshot snapshot = (Snapshot)dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    if (!snapshot) return nil;
    BOOL display = [item isKindOfClass:SCDisplay.class];
    CGImageRef image = display
        ? snapshot(CGDisplayBounds(((SCDisplay *)item).displayID), kCGWindowListOptionOnScreenOnly,
                   kCGNullWindowID, kCGWindowImageNominalResolution)
        : snapshot(CGRectNull, kCGWindowListOptionIncludingWindow, ((SCWindow *)item).windowID,
                   kCGWindowImageBoundsIgnoreFraming | kCGWindowImageNominalResolution);
    if (!image) return nil;
    size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
    CGFloat scale = MIN(1, MIN(320.0 / MAX(1, width), 180.0 / MAX(1, height)));
    width = MAX(1, floor(width * scale));
    height = MAX(1, floor(height * scale));
    CGColorSpaceRef color = CGColorSpaceCreateDeviceRGB();
    CGContextRef ctx = CGBitmapContextCreate(NULL, width, height, 8, 0, color, kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(color);
    CGImageRef thumbnail = NULL;
    if (ctx) {
        CGContextDrawImage(ctx, CGRectMake(0, 0, width, height), image);
        thumbnail = CGBitmapContextCreateImage(ctx);
        CGContextRelease(ctx);
    }
    CGImageRelease(image);
    NSData *data = png(thumbnail);
    if (thumbnail) CGImageRelease(thumbnail);
    return data;
}
void *oc_screen_preview(void *list, size_t index) {
    @autoreleasepool {
        id item = itemAt(list, index);
        if (!item) return NULL;
        if (@available(macOS 14.0, *)) {
            SCContentFilter *filter = filterFor(item);
            SCStreamConfiguration *cfg = [SCStreamConfiguration new];
            configure(cfg, sizeFor(item, filter), 320, 180, 1);
            cfg.showsCursor = NO;
            dispatch_semaphore_t done = dispatch_semaphore_create(0);
            __block NSData *data = nil;
            [SCScreenshotManager captureImageWithFilter:filter configuration:cfg completionHandler:^(CGImageRef image, NSError *error) {
                data = png(image);
                dispatch_semaphore_signal(done);
            }];
            if (dispatch_semaphore_wait(done, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC))) return NULL;
            return owned(data);
        }
        return owned(legacyPreview(item));
    }
}
// One bounded pull returns uint32 JPEG length, JPEG bytes, then stereo float32.
void *oc_screen_packet(void *stream, uint32_t w, uint32_t h, uint32_t fps) {
    @autoreleasepool {
        OCShare *capture = (__bridge OCShare *)stream;
        @synchronized(capture) {
            SCStreamConfiguration *cfg = capture.config;
            size_t oldW = cfg.width, oldH = cfg.height;
            CMTime oldInterval = cfg.minimumFrameInterval;
            configure(cfg, capture.sourceSize, w, h, fps);
            if (cfg.width != oldW || cfg.height != oldH || CMTimeCompare(oldInterval, cfg.minimumFrameInterval))
                [capture.stream updateConfiguration:cfg completionHandler:^(NSError *error) {}];
            [capture.condition lock];
            capture.lastRead = NSProcessInfo.processInfo.systemUptime;
            if (!capture.image && !capture.sound.length && !capture.ended)
                [capture.condition waitUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.25]];
            BOOL ended = capture.ended;
            CIImage *image = capture.image;
            capture.image = nil;
            NSData *sound = capture.sound;
            capture.sound = [NSMutableData data];
            [capture.condition unlock];
            if (ended) return NULL;
            NSData *jpeg = nil;
            if (image) {
                CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
                jpeg = [capture.context JPEGRepresentationOfImage:image colorSpace:color options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.88}];
                CGColorSpaceRelease(color);
            }
            uint32_t length = (uint32_t)jpeg.length;
            NSMutableData *packet = [NSMutableData dataWithBytes:&length length:sizeof(length)];
            if (length) [packet appendData:jpeg];
            [packet appendData:sound];
            return owned(packet);
        }
    }
}
