-- Images can be JPEG as well as WebP: Safari can't make WebP in the browser.
ALTER TABLE prompt_images
  ADD COLUMN format text NOT NULL DEFAULT 'webp' CHECK (format IN ('webp', 'jpeg'));
