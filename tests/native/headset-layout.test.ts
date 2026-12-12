import assert from 'node:assert/strict';
import test from 'node:test';
import { allowsDepthFromSource, circularLensDegrees, circularLensModel, detectHeadsetLayout } from '../../apps/web/src/headset-layout.ts';
import type { SavedHeadsetLayout } from '../../apps/web/src/headset-layout.ts';

test('only an unambiguous lens name applies an optical calibration', () => {
  for (const [title, lens] of [['film.MKX200.mp4', 'mkx200'], ['trip_MKX22', 'mkx22'], ['Ocean MKX220.mov', 'mkx22'],
    ['reef.VRCA220.avi', 'vrca220'], ['camera-rf52', 'rf52']] as const)
    assert.equal(circularLensModel(title), lens);
  for (const title of ['FISHEYE220', 'MKX22_VRCA220', 'VRCA220_RF52', 'clip.MKX200B.mp4'])
    assert.equal(circularLensModel(title), undefined);
});

test('network packing fills missing container metadata and excludes stereo or panoramic sources from conversion', () => {
  const saved: SavedHeadsetLayout = { projection: 'flat', packing: 'full-sbs', swapEyes: true, convergenceDegrees: 0 };
  assert.deepEqual(detectHeadsetLayout('Bay.VR180.HSBS.mkv', 'mono', null, saved, 2, 'half-tab'),
    { projection: '180', packing: 'half-tab', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Bay.HSBS.mkv', 'ab2r', 'equirectangular', saved, 1, 'full-tab'),
    { projection: '360', packing: 'full-tab', swapEyes: true });
  assert.equal(detectHeadsetLayout('Bay.HTAB.mkv', 'sbs2l', null, undefined, 32 / 9, 'half-tab').packing, 'full-sbs');
  assert.equal(detectHeadsetLayout('Bay.mkv', null, null, saved, 16 / 9, 'multiview').packing, null);
  assert.equal(allowsDepthFromSource('Bay.mkv'), true);
  for (const title of ['Bay.HSBS.mkv', 'Bay.VR360.mkv', 'Bay.EAC.mkv', 'Bay.HSBS.FTAB.mkv']) assert.equal(allowsDepthFromSource(title), false);
  assert.equal(allowsDepthFromSource('Bay.mkv', 'unknown'), false);
});

test('uses the full decoded width and the declared eye order for multiview HEVC and MVC', () => {
  assert.deepEqual(detectHeadsetLayout('Bay.HSBS.mkv', 'mvc-right-left', null, undefined, 16 / 9, 'multiview'),
    { projection: 'flat', packing: 'full-sbs', swapEyes: true });
  assert.deepEqual(detectHeadsetLayout('Bay.mkv', 'mvc-left-right'),
    { projection: 'flat', packing: 'full-sbs', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Spatial.HSBS.mov', 'mv-hevc-left-right'),
    { projection: 'flat', packing: 'full-sbs', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Spatial.FTAB.mov', 'mv-hevc-right-left', 'half-equirectangular'),
    { projection: '180', packing: 'full-sbs', swapEyes: true });
});

test('uses the active video track for stereo axis and eye order and the matching file tag for packing', () => {
  assert.deepEqual(detectHeadsetLayout('Deep.VR180.HSBS.mp4', 'sbs2r'), { projection: '180', packing: 'half-sbs', swapEyes: true });
  assert.deepEqual(detectHeadsetLayout('Deep.VR180.HSBS.mp4', 'ab2l'), { projection: '180', packing: 'full-tab', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Deep.Half-OU.mkv', 'ab2r'), { projection: 'flat', packing: 'half-tab', swapEyes: true });
  assert.deepEqual(detectHeadsetLayout('Deep.360VR.FTAB.mkv'), { projection: '360', packing: 'full-tab', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Plain 360p about summer.mkv', 'mono'), { projection: 'flat', packing: 'mono', swapEyes: false });
  assert.equal(detectHeadsetLayout('Movie.HSBS.mp4', 'checkr').packing, null);
  assert.equal(detectHeadsetLayout('Movie.[HSBS][FTAB].mp4').packing, 'mono');
  assert.equal(detectHeadsetLayout('Movie.VR360.VR180.mp4').projection, 'flat');
});

test('preserves suffixes in library titles and recognizes standalone field and view tags', () => {
  const layout = (title: string) => detectHeadsetLayout(title, null, null, undefined, 2);
  assert.deepEqual(layout('Ocean_180_3D.mp4'), { projection: '180', packing: 'full-sbs', swapEyes: false });
  assert.deepEqual(layout('Ocean-360-3DF.mkv'), { projection: '360', packing: 'full-sbs', swapEyes: false });
  assert.deepEqual(layout('Ocean.VR180.HSBS'), { projection: '180', packing: 'half-sbs', swapEyes: false });
  assert.deepEqual(layout('Ocean 360 2D'), { projection: '360', packing: 'mono', swapEyes: false });
  assert.equal(layout('Ocean_3D_HTAB.mp4').packing, 'half-tab');
  assert.equal(layout('Ocean_2D_LR.mp4').packing, null);
  assert.equal(layout('Ocean_360p.3Design.mp4').projection, 'flat');
  assert.equal(layout('180 Days.mkv').projection, 'flat');
  assert.equal(detectHeadsetLayout('Ocean_180_2D', 'ab2l', 'equirectangular').packing, 'full-tab');
  for (const title of ['Ocean_180', 'Ocean_3D', 'Ocean.MVC', 'Ocean.MV-HEVC']) assert.equal(allowsDepthFromSource(title), false);
});

test('prefers the selected video projection over filename hints', () => {
  for (const [metadata, expected] of [['rectilinear', 'flat'], ['equirectangular', '360'], ['half-equirectangular', '180'],
    ['mesh', null], ['cubemap', 'cubemap'], ['fisheye', 'fisheye'], ['partial-equirectangular', null], ['unknown', null]]) {
    assert.equal(detectHeadsetLayout('Ocean.VR180.mkv', 'mono', metadata).projection, expected);
  }
});

test('recognizes equi-angular packing tags while respecting the selected track', () => {
  assert.deepEqual(detectHeadsetLayout('Cliffs.EAC.HSBS.mkv'), { projection: 'eac', packing: 'half-sbs', swapEyes: false });
  assert.equal(detectHeadsetLayout('Reactor.mp4').projection, 'flat');
  assert.equal(detectHeadsetLayout('Cliffs.EAC.mp4', 'mono', 'cubemap').projection, 'cubemap');
  assert.equal(detectHeadsetLayout('Cliffs.EAC.mp4', 'mono', 'mesh').projection, null);
});

test('recognizes vertical cubemap strips and infers stereo packing from one face per row', () => {
  const layout = (title: string, aspect: number) => detectHeadsetLayout(title, null, null, undefined, aspect);
  assert.deepEqual(layout('Poles.C1x6.LR.mp4', 1 / 3), { projection: 'cubemap-1x6', packing: 'full-sbs', swapEyes: false });
  assert.deepEqual(layout('Poles.Cubemap-1×6.BT.mp4', 1 / 6), { projection: 'cubemap-1x6', packing: 'half-tab', swapEyes: true });
  assert.equal(detectHeadsetLayout('Poles.C1x6.mp4', 'mono', 'cubemap').projection, 'cubemap');
  assert.equal(layout('Poles.C1x60.mp4', 1 / 6).projection, 'flat');
});

test('resolves angular extents, explicit eye order and the packed display aspect independently', () => {
  const layout = (title: string, aspect: number) => detectHeadsetLayout(title, 'mono', null, undefined, aspect);
  assert.deepEqual(layout('Bay_180x180_3DH.mp4', 2), { projection: '180', packing: 'full-sbs', swapEyes: false });
  assert.equal(layout('Bay_180x180_3DH.mp4', 1).packing, 'half-sbs');
  assert.deepEqual(layout('Bay_360×180_3DV.mp4', 1), { projection: '360', packing: 'full-tab', swapEyes: false });
  assert.equal(layout('Bay_360x180_TB.mp4', 2).packing, 'half-tab');
  assert.deepEqual(layout('Theatre_RL.mkv', 16 / 9), { projection: 'flat', packing: 'half-sbs', swapEyes: true });
  assert.deepEqual(layout('Faces_360EAC_BTF.mov', 1.5), { projection: 'eac', packing: 'full-tab', swapEyes: true });
  assert.deepEqual(layout('Theatre_LR_HSBS.mkv', 32 / 9), { projection: 'flat', packing: 'half-sbs', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Bay_180x180_RL.mp4', 'ab2l', 'equirectangular', undefined, 1),
    { projection: '360', packing: 'full-tab', swapEyes: false });
  assert.equal(layout('TBD.Movie.EAC360p.1180x180.3DVision.mp4', 2).packing, 'mono');
  assert.equal(layout('TBD.Movie.EAC360p.1180x180.3DVision.mp4', 2).projection, 'flat');
  assert.equal(layout('Theatre_LR_RL.mkv', 16 / 9).packing, null);
  assert.equal(layout('Theatre_FSBS_HSBS.mkv', 16 / 9).packing, null);
  assert.equal(layout('Theatre_LR.mkv', NaN).packing, 'full-sbs');
});

test('fills missing projection and packing from this movie while retaining explicit track and filename hints', () => {
  const saved: SavedHeadsetLayout = { projection: 'fisheye', packing: 'half-sbs', swapEyes: true, lensDegrees: 205, convergenceDegrees: 0.4 };
  assert.deepEqual(detectHeadsetLayout('Movie.mp4', 'mono', null, saved), { projection: 'fisheye', packing: 'half-sbs', swapEyes: true });
  assert.deepEqual(detectHeadsetLayout('Movie.EAC.FTAB.mp4', 'mono', null, saved), { projection: 'eac', packing: 'full-tab', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Movie.HSBS.mp4', 'sbs2l', 'rectilinear', saved), { projection: 'flat', packing: 'half-sbs', swapEyes: false });
  assert.deepEqual(detectHeadsetLayout('Movie.HSBS.mp4', 'checkr', 'mesh', saved), { projection: null, packing: null, swapEyes: false });
});

test('uses bounded circular lens tags and preserves the container projection and stereo packing', () => {
  assert.equal(circularLensDegrees('Dive.Fisheye_205deg.HSBS.mkv'), 205);
  assert.equal(circularLensDegrees('Dive.Fisheye.mp4'), 180);
  assert.equal(circularLensDegrees('Dive.Fisheye400.mkv'), undefined);
  assert.equal(circularLensDegrees('Dive.220p.mp4'), undefined);
  assert.deepEqual(detectHeadsetLayout('Dive.Fisheye220.HSBS.mkv'), { projection: 'fisheye', packing: 'half-sbs', swapEyes: false });
  assert.equal(detectHeadsetLayout('Dive.Fisheye220.mkv', 'mono', 'rectilinear').projection, 'flat');
});

test('resolves dual fisheye capture tags without overriding a declared layout', () => {
  for (const [tag, angle] of [['F180', 180], ['180F', 180], ['RF52', 190], ['FISHEYE190', 190],
    ['mkx200', 200], ['MKX22', 220], ['MKX220', 220], ['VRCA220', 220]] as const) {
    const title = 'Harbor_' + tag + '.mp4';
    assert.equal(circularLensDegrees(title), angle);
    assert.equal(allowsDepthFromSource(title), false);
    assert.deepEqual(detectHeadsetLayout(title, 'mono', null, undefined, 2),
      { projection: 'fisheye', packing: 'full-sbs', swapEyes: false });
    assert.equal(detectHeadsetLayout(title, null, null, undefined, 1).packing, 'half-sbs');
    assert.equal(detectHeadsetLayout(title, 'ab2r', null, undefined, 0.5).packing, 'full-tab');
    assert.equal(detectHeadsetLayout(title, 'mono', null, undefined, 2, 'half-tab').packing, 'half-tab');
    assert.equal(detectHeadsetLayout(title, 'mono', 'rectilinear').packing, 'mono');
  }
  assert.equal(detectHeadsetLayout('Harbor_MKX200_RL').swapEyes, true);
  assert.equal(detectHeadsetLayout('Harbor_MKX200_VRCA220.mkv').projection, null);
  assert.equal(allowsDepthFromSource('Harbor_MKX200_VRCA220.mkv'), false);
  assert.equal(circularLensDegrees('Harbor.MKX2200.RF52A.MKV'), undefined);
});
