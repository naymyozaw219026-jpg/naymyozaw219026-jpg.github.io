// HEIC photos (web 1.10.7 — "the photo can't be sent", 2026-12-08): some phone cameras save photos as HEIC,
// which Chrome / Android can't open. This worker opens one with libheif (vendor/libheif.js, LGPL-3.0) and
// sends back its pixels; media.js then makes the usual JPEG of it. A worker, so the app doesn't freeze while
// a big photo is opened; it is only started when such a photo is chosen (the library is 2 MB).
import makeLibheif from "../vendor/libheif.js";

self.onmessage = async ({ data: bytes }) => {
  let libheif, decoder, images = [];
  try {
    libheif = makeLibheif();
    decoder = new libheif.HeifDecoder();
    images = decoder.decode(new Uint8Array(bytes));
    const image = images.find((one) => one.is_primary()) || images[0];   // (a burst / depth photo: the main one)
    if (!image) throw new Error("not a HEIC photo");
    const width = image.get_width();
    const height = image.get_height();
    const pixels = new Uint8ClampedArray(width * height * 4);
    const done = await new Promise((resolve) => image.display({ data: pixels, width, height }, resolve));
    if (!done) throw new Error("the HEIC photo could not be opened");
    self.postMessage({ width, height, pixels }, [pixels.buffer]);
  } catch (error) {
    self.postMessage({ error: String(error?.message || error) });
  } finally {
    images.forEach((one) => one.free());
    if (decoder?.decoder) libheif.heif_context_free(decoder.decoder);
  }
};
