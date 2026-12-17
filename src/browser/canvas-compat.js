/* Runs in the Chromium page realm with DT_CANVAS_SEED supplied by the profile. */
(() => {
  'use strict';

  if (typeof DT_CANVAS_SEED !== 'number') return;
  const seed = DT_CANVAS_SEED >>> 0;
  const context = globalThis.CanvasRenderingContext2D?.prototype;
  const canvas = globalThis.HTMLCanvasElement?.prototype;
  if (!context || !canvas) return;

  const nativeRead = context.getImageData;
  const nativeWrite = context.putImageData;
  const nativeDraw = context.drawImage;
  const nativeContext = canvas.getContext;
  const nativeURL = canvas.toDataURL;
  const nativeBlob = canvas.toBlob;
  const nativeToString = Function.prototype.toString;
  const create = globalThis.Document?.prototype?.createElement;
  const maxSnapshotPixels = 4 * 1024 * 1024;

  // Record native toString representations in an unobservable closure WeakMap (zero prototype pollution).
  const nativeStringMap = new WeakMap();

  function cleanErrorStack(error) {
    if (error && typeof error.stack === 'string' && error.stack.includes('chrome-extension://')) {
      try {
        const lines = error.stack.split('\n').filter(line => !line.includes('chrome-extension://'));
        error.stack = lines.join('\n');
      } catch (_) {}
    }
    return error;
  }

  function maskAsNative(wrapper, original) {
    const expectedText = nativeToString.call(original);
    nativeStringMap.set(wrapper, expectedText);
    const nameDesc = Object.getOwnPropertyDescriptor(original, 'name');
    if (nameDesc) {
      try { Object.defineProperty(wrapper, 'name', nameDesc); } catch (_) {}
    }
    const lenDesc = Object.getOwnPropertyDescriptor(original, 'length');
    if (lenDesc) {
      try { Object.defineProperty(wrapper, 'length', lenDesc); } catch (_) {}
    }
    return wrapper;
  }

  const nativeGetPrototypeOf = Object.getPrototypeOf;
  const nativeGetOwnPropertyDescriptor = Object.getOwnPropertyDescriptor;
  const nativeHasOwn = Object.prototype.hasOwnProperty;
  const fnProto = Function.prototype;
  let delegatingToString = false;

  // Use concise method syntax so wrapped functions have no .prototype and are non-constructible like real DOM methods.
  const wrappedToString = ({
    toString() {
      if (nativeStringMap.has(this)) return nativeStringMap.get(this);
      if (!delegatingToString && typeof this === 'function') {
        try {
          const proto = nativeGetPrototypeOf(this);
          if (proto && proto !== fnProto && typeof proto === 'function' && nativeHasOwn.call(proto, 'call')) {
            if (nativeToString.call(proto) === 'function () { [native code] }') {
              const ownToString = nativeGetOwnPropertyDescriptor(proto, 'toString')?.value;
              if (typeof ownToString === 'function' && ownToString !== wrappedToString) {
                delegatingToString = true;
                try {
                  return ownToString.call(this);
                } finally {
                  delegatingToString = false;
                }
              }
            }
          }
        } catch (_) {}
      }
      try {
        return nativeToString.call(this);
      } catch (error) {
        throw cleanErrorStack(error);
      }
    }
  }).toString;
  maskAsNative(wrappedToString, nativeToString);
  const toStringDesc = Object.getOwnPropertyDescriptor(Function.prototype, 'toString');
  if (toStringDesc && toStringDesc.configurable) {
    Object.defineProperty(Function.prototype, 'toString', { ...toStringDesc, value: wrappedToString });
  }

  function adjust(image, x, y) {
    const pixels = image.data;
    if (!(pixels instanceof Uint8ClampedArray)) return image;
    for (let row = 0; row < image.height; row++) {
      const rowKey = seed ^ Math.imul((y + row) | 0, 0x9e3779b1);
      for (let col = 0; col < image.width; col++) {
        const offset = (row * image.width + col) * 4;
        if (pixels[offset + 3] < 128) continue;
        let hash = rowKey ^ Math.imul((x + col) | 0, 0x85ebca6b);
        hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
        hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
        hash ^= hash >>> 16;
        if ((hash & 7) === 0) {
          const channel = (hash >>> 8) % 3;
          pixels[offset + channel] ^= 1;
        }
      }
    }
    return image;
  }

  function replace(object, name, original, wrapper) {
    maskAsNative(wrapper, original);
    const property = Object.getOwnPropertyDescriptor(object, name);
    Object.defineProperty(object, name, { ...property, value: wrapper });
  }

  function snapshot(source) {
    const width = source?.width;
    const height = source?.height;
    if (!width || !height || width * height > maxSnapshotPixels || !create) return null;
    try {
      const ownerDocument = source.ownerDocument || globalThis.document;
      if (!ownerDocument) return null;
      const copy = create.call(ownerDocument, 'canvas');
      copy.width = width;
      copy.height = height;
      const target = nativeContext.call(copy, '2d');
      if (!target) return null;
      nativeDraw.call(target, source, 0, 0);
      const pixels = adjust(nativeRead.call(target, 0, 0, width, height), 0, 0);
      nativeWrite.call(target, pixels, 0, 0);
      return copy;
    } catch {
      // Let the original API handle unreadable or cross-origin canvases.
      return null;
    }
  }

  replace(context, 'getImageData', nativeRead, ({
    getImageData(x, y, width, height) {
      let result;
      try {
        result = nativeRead.apply(this, arguments);
      } catch (error) {
        throw cleanErrorStack(error);
      }
      const left = Math.trunc(Number(x)) + Math.min(0, Math.trunc(Number(width)));
      const top = Math.trunc(Number(y)) + Math.min(0, Math.trunc(Number(height)));
      return adjust(result, left, top);
    }
  }).getImageData);

  const isHtmlCanvas = value => Boolean(value && globalThis.HTMLCanvasElement && value instanceof globalThis.HTMLCanvasElement);
  const isOffscreenCanvas = value => Boolean(value && globalThis.OffscreenCanvas && value instanceof globalThis.OffscreenCanvas);

  replace(canvas, 'toDataURL', nativeURL, ({
    toDataURL() {
      try {
        const target = isHtmlCanvas(this) ? (snapshot(this) || this) : this;
        return nativeURL.apply(target, arguments);
      } catch (error) {
        throw cleanErrorStack(error);
      }
    }
  }).toDataURL);

  replace(canvas, 'toBlob', nativeBlob, ({
    toBlob(callback) {
      try {
        const target = isHtmlCanvas(this) ? (snapshot(this) || this) : this;
        return nativeBlob.apply(target, arguments);
      } catch (error) {
        throw cleanErrorStack(error);
      }
    }
  }).toBlob);

  // Chromium's offscreen canvas lives in a separate API surface from
  // HTMLCanvasElement. Keep pixel reads and encoded output on the same seed.
  const offscreenContext = globalThis.OffscreenCanvasRenderingContext2D?.prototype;
  if (offscreenContext && typeof offscreenContext.getImageData === 'function' &&
      offscreenContext.getImageData !== nativeRead) {
    const nativeOffscreenRead = offscreenContext.getImageData;
    replace(offscreenContext, 'getImageData', nativeOffscreenRead, ({
      getImageData(x, y, width, height) {
        let result;
        try {
          result = nativeOffscreenRead.apply(this, arguments);
        } catch (error) {
          throw cleanErrorStack(error);
        }
        const left = Math.trunc(Number(x)) + Math.min(0, Math.trunc(Number(width)));
        const top = Math.trunc(Number(y)) + Math.min(0, Math.trunc(Number(height)));
        return adjust(result, left, top);
      }
    }).getImageData);
  }

  const offscreenCanvas = globalThis.OffscreenCanvas?.prototype;
  if (offscreenCanvas && typeof offscreenCanvas.convertToBlob === 'function') {
    const nativeConvertToBlob = offscreenCanvas.convertToBlob;
    replace(offscreenCanvas, 'convertToBlob', nativeConvertToBlob, ({
      convertToBlob(options) {
        if (!isOffscreenCanvas(this) || (options !== undefined && options !== null && typeof options !== 'object')) {
          try {
            return nativeConvertToBlob.apply(this, arguments);
          } catch (error) {
            throw cleanErrorStack(error);
          }
        }
        let copy;
        try {
          copy = snapshot(this);
        } catch {
          copy = null;
        }
        if (!copy) {
          try {
            return nativeConvertToBlob.apply(this, arguments);
          } catch (error) {
            throw cleanErrorStack(error);
          }
        }
        const settings = options || {};
        return new Promise((resolve, reject) => {
          try {
            nativeBlob.call(copy, blob => blob ? resolve(blob) : reject(new Error('Canvas 转换失败')), settings.type, settings.quality);
          } catch (error) {
            reject(cleanErrorStack(error));
          }
        });
      }
    }).convertToBlob);
  }
})();
