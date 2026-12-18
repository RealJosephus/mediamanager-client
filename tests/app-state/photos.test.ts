import assert from 'node:assert/strict';
import test from 'node:test';
import { fitPhoto, photoFacts, resizePhoto, slideLocation, transformPhoto } from '../../packages/app-state/src/photos.ts';

test('photo zoom holds the focal point and clamps the pan to the fitted image', () => {
  const view = { width: 1000, height: 800 }, point = { x: 700, y: 460 };
  const zoom = transformPhoto(view, 2, fitPhoto, point, point, 2);
  assert.deepEqual(zoom, { scale: 2, x: -200, y: -60 });
  assert.deepEqual(transformPhoto(view, 2, zoom, point, { x: -500, y: 850 }, 1), { scale: 2, x: -500, y: 100 });
  assert.deepEqual(transformPhoto(view, .5, fitPhoto, point, point, 2), { scale: 2, x: 0, y: -60 });
  assert.equal(transformPhoto(view, .5, zoom, point, point, .1), fitPhoto);
  assert.equal(transformPhoto(view, .5, zoom, point, point, 10).scale, 8);
});

test('resizing a zoomed photo preserves the center and clamps only axes that no longer fit', () => {
  const view = { width: 1000, height: 800 }, zoom = { scale: 2, x: -200, y: -60 };
  assert.deepEqual(resizePhoto(view, { width: 500, height: 400 }, 2, zoom), { scale: 2, x: -100, y: -30 });
  assert.deepEqual(resizePhoto(view, { width: 800, height: 1000 }, 2, zoom), { scale: 2, x: -160, y: 0 });
  assert.deepEqual(resizePhoto(view, { width: 1000, height: 960 }, 2, zoom), { scale: 2, x: -200, y: -20 });
  assert.equal(resizePhoto(view, { width: 0, height: 0 }, 2, zoom), zoom);
  assert.equal(resizePhoto(view, { width: 800, height: 1000 }, 2, fitPhoto), fitPhoto);
});

test('photo information distinguishes creation and exposure and reports only actual data', () => {
  const item = { kind: 'photo' as const, id: 'a', title: 'Water', imageUrl: 'image' };
  assert.deepEqual(photoFacts(item), []);
  const details = new Map(photoFacts({ ...item, cameraMake: 'One', cameraModel: 'One Two', exposureSeconds: .008,
    apertureValue: 0, shutterSpeedValue: -2, createdAt: '2021-08-05' }));
  assert.equal(details.get('player:photoCamera'), 'One Two');
  assert.equal(details.get('player:photoExposure'), '1/125 s');
  assert.equal(details.get('player:photoAperture'), '0');
  assert.equal(details.get('player:photoShutter'), '-2');
  assert.ok(details.has('player:photoCreated'));
  assert.ok(!details.has('player:photoTaken'));
  const german = new Map(photoFacts({ ...item, apertureValue: 2.8, iso: 3200,
    takenAt: '2021-08-05T17:03:00', createdAt: '2021-08-06' }, 'de-DE', 'h23'));
  assert.equal(german.get('player:photoAperture'), '2,8');
  assert.equal(german.get('player:photoIso'), '3200');
  assert.match(german.get('player:photoTaken')!, /17:03$/);
  assert.ok(!german.has('player:photoCreated'));
  assert.ok(!new Map(photoFacts({ ...item, takenAt: 'invalid' })).has('player:photoTaken'));
});

test('a removed slide falls back to the same position, then the previous last item', () => {
  const slides = ['a', 'b', 'c'].map(key => ({ key, id: key, title: key }));
  assert.equal(slideLocation(slides, 'b', 0), 1);
  assert.equal(slideLocation(slides.filter(s => s.key !== 'b'), 'b', 1), 1);
  assert.equal(slideLocation(slides.slice(0, -1), 'c', 2), 1);
  assert.equal(slideLocation([], 'c', 2), -1);
});
