// Test-only readback of libmpv's presented composition buffer, before Windows desktop effects.
#define COBJMACROS
#include <d3d10.h>
#include <d3d11.h>
#include <dxgi.h>
#include <mpv/client.h>
#include <assert.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>

void check_presented_mask(mpv_handle *p, const char **scene, const char *reference_path, bool mirrored)
{
    enum { W = 256, H = 144 };
    unsigned char reference[W * H];
    FILE *f = fopen(reference_path, "rb");
    assert(f && fread(reference, 1, sizeof(reference), f) == sizeof(reference));
    fclose(f);

    int64_t address = 0;
    assert(mpv_get_property(p, "display-swapchain", MPV_FORMAT_INT64, &address) >= 0 && address);
    IDXGISwapChain *swap = (IDXGISwapChain *)(intptr_t)address;
    IDXGISwapChain_AddRef(swap);
    ID3D11Device *device = NULL;
    assert(SUCCEEDED(IDXGISwapChain_GetDevice(swap, &IID_ID3D11Device, (void **)&device)));
    ID3D11DeviceContext *ctx = NULL;
    ID3D11Device_GetImmediateContext(device, &ctx);
    ID3D10Multithread *threads = NULL;
    assert(SUCCEEDED(ID3D11Device_QueryInterface(device, &IID_ID3D10Multithread, (void **)&threads)));
    ID3D10Multithread_SetMultithreadProtected(threads, TRUE);
    ID3D11Texture2D *buffer = NULL, *staging = NULL;
    assert(SUCCEEDED(IDXGISwapChain_GetBuffer(swap, 0, &IID_ID3D11Texture2D, (void **)&buffer)));
    D3D11_TEXTURE2D_DESC desc;
    ID3D11Texture2D_GetDesc(buffer, &desc);
    assert(desc.Width == W && desc.Height == H && desc.Format == DXGI_FORMAT_R8G8B8A8_UNORM);
    desc.Usage = D3D11_USAGE_STAGING;
    desc.BindFlags = desc.MiscFlags = 0;
    desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    assert(SUCCEEDED(ID3D11Device_CreateTexture2D(device, &desc, NULL, &staging)));

    // Paused redraws populate the buffers of the flip-sequential swapchain. The test glyph
    // spans the viewport, so each magenta pixel is background and each exposed movie pixel is foreground.
    int64_t deadline = mpv_get_time_us(p) + 30000000;
    double iou = 0;
    do {
        assert(mpv_command(p, scene) >= 0);
        Sleep(80);
        ID3D10Multithread_Enter(threads);
        ID3D11DeviceContext_CopyResource(ctx, (ID3D11Resource *)staging, (ID3D11Resource *)buffer);
        D3D11_MAPPED_SUBRESOURCE mapped;
        assert(SUCCEEDED(ID3D11DeviceContext_Map(ctx, (ID3D11Resource *)staging, 0, D3D11_MAP_READ, 0, &mapped)));
        int intersection = 0, either = 0;
        for (int y = 0; y < H; y++) {
            const uint8_t *row = (const uint8_t *)mapped.pData + y * mapped.RowPitch;
            for (int x = 0; x < W; x++) {
                const uint8_t *rgb = row + 4 * x;
                bool foreground = !(rgb[0] > 170 && rgb[1] < 70 && rgb[2] > 170);
                bool expected = reference[y * W + x] >= 128;
                intersection += foreground && expected;
                either += foreground || expected;
            }
        }
        ID3D11DeviceContext_Unmap(ctx, (ID3D11Resource *)staging, 0);
        ID3D10Multithread_Leave(threads);
        iou = (double)intersection / either;
    } while (iou < 0.94 && mpv_get_time_us(p) < deadline);
    printf("Presented H.264 %s foreground vs MediaPipe reference: IoU %.5f\n", mirrored ? "mirrored" : "original", iou);
    fflush(stdout);
    assert(iou >= 0.94);
    ID3D11Texture2D_Release(staging);
    ID3D11Texture2D_Release(buffer);
    ID3D10Multithread_Release(threads);
    ID3D11DeviceContext_Release(ctx);
    ID3D11Device_Release(device);
    IDXGISwapChain_Release(swap);
}
