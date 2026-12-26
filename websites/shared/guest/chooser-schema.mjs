import { z } from "astro/zod";
import { version } from "./schema.mjs";

const venue = z.enum(["bar", "italia"]);
const image = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/);
const text = (length) => z.string().trim().max(length);
const card = z.strictObject({
  id: venue,
  name: text(160).min(1),
  intro: text(6000),
  hero: image,
  heroScope: z.literal("chooser").optional(),
  logo: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\.(png|webp)$/),
  imageWidths: z.record(image, z.number().int().min(961).max(16000)),
  focus: z.strictObject({
    x: z.number().int().min(0).max(100),
    y: z.number().int().min(0).max(100),
  }).optional(),
  button: text(100).min(1),
  visible: z.boolean(),
});

export const chooserDraft = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.literal("chooser"),
  version,
  title: text(160).min(1),
  subtitle: text(300),
  description: text(2000),
  background: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  seoTitle: text(160),
  seoDescription: text(320),
  cards: z.array(card).length(2)
    .refine((cards) => new Set(cards.map(({ id }) => id)).size === 2, "Duplicate venue"),
});
export const chooserSnapshot = chooserDraft.refine(
  ({ cards }) => cards.some(({ visible }) => visible), "A visible venue is required",
);

export function initialChooser(venues) {
  return chooserSnapshot.parse({
    schemaVersion: 1,
    id: "chooser",
    version: "v1",
    title: "Выберите ресторан",
    subtitle: "",
    description: "",
    seoTitle: "",
    seoDescription: "",
    cards: venues.map(({ id, name, intro, hero, logo, imageWidths, imageFocus }) => ({
      id, name, intro, hero, logo,
      imageWidths: Object.hasOwn(imageWidths, hero) ? { [hero]: imageWidths[hero] } : {},
      ...(imageFocus?.[hero] && { focus: imageFocus[hero] }),
      button: "Перейти на сайт ↗", visible: true,
    })),
  });
}
