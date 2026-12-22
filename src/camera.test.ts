import { describe, expect, it, vi } from 'vitest';
import {
  captureBest,
  defaultCameraSettings,
  defaultCorners,
  homography,
  isFullFrameCorners,
  focusCameraSettings,
  outputRatio,
  rotatedSize,
  validateSettings,
} from './camera';
import { loadCameraSettings, saveCameraSettings } from './camera-settings';

describe('camera geometry', () => {
  it('keeps exact dimensions at right-angle rotations', () => {
    expect(rotatedSize(1920, 1080, 0)).toEqual({ width: 1920, height: 1080 });
    expect(rotatedSize(1920, 1080, 90)).toEqual({ width: 1080, height: 1920 });
    expect(rotatedSize(1920, 1080, 180)).toEqual({ width: 1920, height: 1080 });
    expect(rotatedSize(1920, 1080, 270)).toEqual({ width: 1080, height: 1920 });
  });

  it('maps a full frame to itself and rejects crossed or collapsed corners', () => {
    const identity = homography(defaultCorners);
    expect(identity.map((n) => Math.round(n * 1e6) / 1e6)).toEqual([1, 0, 0, 0, 1, 0, 0, 0]);
    expect(() =>
      homography([
        [0, 0],
        [1, 1],
        [1, 0],
        [0, 1],
      ]),
    ).toThrow();
    expect(() =>
      homography([
        [0, 0],
        [0, 0],
        [1, 1],
        [0, 1],
      ]),
    ).toThrow();
  });
  it('maps a trapezoid accurately via homography', () => {
    const trapezoid: [number, number][] = [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.8, 0.9],
      [0.2, 0.9],
    ];
    const h = homography(trapezoid);
    for (let i = 0; i < 4; i++) {
      const [u, v] = defaultCorners[i];
      const w = h[6] * u + h[7] * v + 1;
      const sx = (h[0] * u + h[1] * v + h[2]) / w;
      const sy = (h[3] * u + h[4] * v + h[5]) / w;
      expect(sx).toBeCloseTo(trapezoid[i][0], 6);
      expect(sy).toBeCloseTo(trapezoid[i][1], 6);
    }
  });

  it('maps a selected question to source corners without resetting the page calibration', () => {
    const page={...defaultCameraSettings,corners:[[0.1,0.1],[0.9,0.1],[0.9,0.9],[0.1,0.9]] as [number,number][]};
    const focused=focusCameraSettings(page,[0.25,0.25,0.75,0.75]);
    expect(focused.corners[0][0]).toBeCloseTo(0.3);
    expect(focused.corners[0][1]).toBeCloseTo(0.3);
    expect(focused.corners[2][0]).toBeCloseTo(0.7);
    expect(focused.corners[2][1]).toBeCloseTo(0.7);
    const a4 = focusCameraSettings({ ...page, outputAspect: 'a4-portrait' }, [0, 0, 1, 0.2]);
    expect(a4.outputAspect).toBe('auto');
    expect(outputRatio(a4, 1920, 1080)).toBeCloseTo(1920 / 216);
    expect(page.corners[0]).toEqual([0.1,0.1]);
    expect(isFullFrameCorners(defaultCorners)).toBe(true);
    expect(isFullFrameCorners(page.corners)).toBe(false);
  });

  it('keeps uncropped aspect ratios and validates fine rotation limits', () => {
    expect(outputRatio(defaultCameraSettings, 1920, 1080)).toBeCloseTo(16 / 9);
    expect(
      outputRatio({ ...defaultCameraSettings, outputAspect: 'a4-portrait' }, 1920, 1080),
    ).toBeCloseTo(1 / Math.SQRT2);
    for (const corners of [null, [null, null, null, null], [0, 0, 0, 0]]) {
      expect(() => validateSettings({ ...defaultCameraSettings, corners })).toThrow('無效的校正範圍');
    }
    expect(() => validateSettings({ ...defaultCameraSettings, fineRotation: 16 })).toThrow();
  });
  it('preserves narrow vertical question and wide line aspect ratios', () => {
    const narrow = { ...defaultCameraSettings, corners: [[0,0],[0.1,0],[0.1,1],[0,1]] as [number,number][] };
    expect(outputRatio(narrow, 1920, 1080)).toBeCloseTo(192 / 1080);
    const wide = { ...defaultCameraSettings, corners: [[0,0],[1,0],[1,0.1],[0,0.1]] as [number,number][] };
    expect(outputRatio(wide, 1920, 1080)).toBeCloseTo(1920 / 108);
  });

  it('captureBest prefers PNG and falls back to downscaled JPEG without re-running homography', () => {
    const encoded: Array<{ type: string; quality?: number; width: number }> = [];
    let getImageDataCalls = 0;
    const makeCanvas = () => {
      const canvas: any = {
        width: 0,
        height: 0,
        getContext: () => ({
          setTransform: () => {},
          clearRect: () => {},
          translate: () => {},
          rotate: () => {},
          drawImage: () => {},
          getImageData: (_x: number, _y: number, w: number, h: number) => {
            getImageDataCalls++;
            return { data: new Uint8ClampedArray(w * h * 4) };
          },
          createImageData: (w: number, h: number) => ({ data: new Uint8ClampedArray(w * h * 4) }),
          putImageData: () => {},
        }),
        toDataURL: (type: string, quality?: number) => {
          encoded.push({ type, quality, width: canvas.width });
          if (type === 'image/png') return 'data:image/png;base64,' + 'A'.repeat(200);
          return `data:image/jpeg;base64,${'B'.repeat(canvas.width > 1280 ? 120 : 60)}`;
        },
      };
      return canvas;
    };
    vi.stubGlobal('HTMLVideoElement', class {});
    vi.stubGlobal('document', { createElement: () => makeCanvas() });
    try {
      const img = { naturalWidth: 3000, naturalHeight: 20 } as unknown as HTMLImageElement;
      const smallPng = captureBest(img, defaultCameraSettings, 500);
      expect(smallPng.startsWith('data:image/png;base64,')).toBe(true);
      expect(getImageDataCalls).toBe(0);

      // Even a 1% crop must not be treated as a full-frame preview.
      const cropped = focusCameraSettings(defaultCameraSettings, [0.01, 0, 1, 1]);
      captureBest(img, cropped, 500);
      expect(getImageDataCalls).toBe(1);
      expect(encoded.at(-1)?.width).toBe(2970);

      encoded.length = 0;
      getImageDataCalls = 0;
      const highJpeg = captureBest(img, { ...defaultCameraSettings, fineRotation: 0.001 }, 160);
      expect(highJpeg.startsWith('data:image/jpeg;base64,')).toBe(true);
      expect(getImageDataCalls).toBe(1);
      expect(encoded.map((e) => [e.type, e.width])).toEqual([
        ['image/png', 3001],
        ['image/jpeg', 2560],
      ]);

      encoded.length = 0;
      getImageDataCalls = 0;
      const lowJpeg = captureBest(img, { ...defaultCameraSettings, fineRotation: 0.001 }, 100);
      expect(lowJpeg.startsWith('data:image/jpeg;base64,')).toBe(true);
      expect(getImageDataCalls).toBe(1);
      expect(encoded.map((e) => [e.type, e.width])).toEqual([
        ['image/png', 3001],
        ['image/jpeg', 2560],
        ['image/jpeg', 1280],
      ]);
      expect(() => captureBest(img, defaultCameraSettings, 40)).toThrow('照片無法編碼或過大');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('camera settings', () => {
  it('migrates old four-corner calibration once and separates camera resolutions', () => {
    const values = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        values.set(key, value);
      },
      removeItem: (key: string) => {
        values.delete(key);
      },
    });
    const oldCorners: [number, number][] = [
      [0.1, 0.1],
      [0.9, 0.1],
      [0.8, 0.9],
      [0.2, 0.9],
    ];
    values.set('camera-corners', JSON.stringify(oldCorners));
    const migrated = loadCameraSettings('first', 1920, 1080);
    expect(migrated.corners).toEqual(oldCorners);
    expect(values.has('camera-corners')).toBe(false);
    expect(loadCameraSettings('second', 1920, 1080).corners).toEqual(defaultCorners);
    expect(loadCameraSettings('first', 1280, 720).corners).toEqual(defaultCorners);
    saveCameraSettings('first', 1920, 1080, { ...migrated, rotation: 90 });
    expect(loadCameraSettings('first', 1920, 1080).rotation).toBe(90);
    vi.unstubAllGlobals();
  });
});
