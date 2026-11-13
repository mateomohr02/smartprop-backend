import { describe, expect, it } from "vitest";
import { createMediaUrls } from "./property.media-urls.js";

describe("createMediaUrls", () => {
  const urls = createMediaUrls("demo-cloud");
  const id = "smartprop/t/properties/p/foto_1";

  it("arma la URL original y la miniatura de una imagen o un plano", () => {
    expect(urls.url(id, "image")).toBe(`https://res.cloudinary.com/demo-cloud/image/upload/${id}`);
    expect(urls.thumbnail(id, "floorplan")).toBe(
      `https://res.cloudinary.com/demo-cloud/image/upload/c_fill,w_320,h_240,q_auto,f_auto/${id}`,
    );
  });

  it("un video usa el recurso video y su miniatura es un fotograma .jpg", () => {
    expect(urls.url(id, "video")).toBe(`https://res.cloudinary.com/demo-cloud/video/upload/${id}`);
    expect(urls.thumbnail(id, "video")).toBe(
      `https://res.cloudinary.com/demo-cloud/video/upload/so_0,c_fill,w_320,h_240,q_auto,f_auto/${id}.jpg`,
    );
  });
});
