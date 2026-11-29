// LinkedIn's "images as a PDF carousel" option builds a PDF with image-to-pdf,
// which needs Node streams and fonts that Workers don't have. Posting images
// normally works; this option fails with a clear error instead.
export default function imageToPDF(): never {
  throw new Error('LinkedIn PDF carousels (post_as_images_carousel) are not supported by postizEZ; post the images normally');
}
export const sizes = {};
