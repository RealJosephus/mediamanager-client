#include <assert.h>
#include <math.h>
#include <stdio.h>
#include <libavfilter/avfilter.h>
#include <rubberband/rubberband-c.h>

int main(void)
{
    assert(avfilter_get_by_name("rubberband"));
    RubberBandState state = rubberband_new(48000, 1, RubberBandOptionProcessRealTime | RubberBandOptionThreadingNever, 1.0, 1.0);
    assert(state);
    rubberband_set_time_ratio(state, 1.25);
    assert(fabs(rubberband_get_time_ratio(state) - 1.25) < 0.00001);
    float input[512], output[512];
    const float *source[] = {input};
    float *result[] = {output};
    unsigned long samples = 0;
    float peak = 0;
    for (unsigned int block = 0; block < 64; block++) {
        for (unsigned int i = 0; i < 512; i++) input[i] = sinf((block * 512 + i) * 0.05f);
        rubberband_process(state, source, 512, block == 63);
        int ready;
        while ((ready = rubberband_available(state)) > 0) {
            unsigned int count = rubberband_retrieve(state, result, ready > 512 ? 512 : (unsigned int)ready);
            assert(count > 0);
            samples += count;
            for (unsigned int i = 0; i < count; i++) peak = fmaxf(peak, fabsf(output[i]));
        }
    }
    assert(samples > 32768 && peak > 0.1f);
    rubberband_delete(state);
    printf("Stretched 32768 input samples to %lu, peak %.3f\n", samples, peak);
    return 0;
}
