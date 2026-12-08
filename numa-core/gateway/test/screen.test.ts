import assert from "node:assert/strict";
import test from "node:test";
import { ScreenFrameStore } from "../src/screen.ts";

const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);

test("screen frame store accepts a PNG and exposes metadata without pixels", () => {
  const store = new ScreenFrameStore();
  const metadata = store.put({
    imageBase64: png.toString("base64"),
    width: 1920,
    height: 1080,
    monitor: "DISPLAY1",
    cursorX: 400,
    cursorY: 250,
  });

  assert.equal(metadata.contentType, "image/png");
  assert.equal(metadata.bytes, png.length);
  assert.equal(metadata.monitor, "DISPLAY1");
  assert.equal(store.get()?.bytes.equals(png), true);
});

test("screen frame store rejects unsupported images and invalid dimensions", () => {
  const store = new ScreenFrameStore();
  assert.throws(
    () =>
      store.put({
        imageBase64: Buffer.from("not an image").toString("base64"),
        width: 1,
        height: 1,
        monitor: "DISPLAY1",
      }),
    /PNG or JPEG/,
  );
  assert.throws(
    () =>
      store.put({
        imageBase64: png.toString("base64"),
        width: 0,
        height: 1,
        monitor: "DISPLAY1",
      }),
    /width is invalid/,
  );
});
