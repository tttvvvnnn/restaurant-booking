import { z } from "astro/zod";
import { catalog as draftCatalog, catalogVariant } from "./draft-catalog.mjs";
import labels from "./labels.json" with { type: "json" };

export const version = z.string().regex(/^v[1-9][0-9]{0,15}$/);
const token = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/);
const text = z.string();
const photo = token;
const document = (extensions) =>
  z
    .string()
    .regex(
      new RegExp("^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}\\.(" + extensions + ")$"),
    );
const sections = Object.keys(labels);
const identified = (entry) =>
  z
    .array(entry)
    .refine(
      (items) => new Set(items.map((item) => item.id)).size === items.length,
      "Duplicate IDs",
    );
const money = z.union([
  z.number().nonnegative(),
  z.string().regex(/^(?:[0-9]+(?:\.[0-9]+)?|—)$/),
]);
const item = z
  .object({
    id: token,
    title: text.min(1),
    description: text,
    photo: photo.optional(),
    visible: z.boolean().optional(),
    available: z.boolean().optional(),
    composition: text.optional(),
    variants: identified(catalogVariant).refine(items => items.length >= 1 && items.length <= 24).optional(),
    size: z.union([text, z.array(text).min(1)]),
    price: z.union([money, z.array(money).min(1)]),
  })
  .refine(
    ({ size, price }) =>
      Array.isArray(size) === Array.isArray(price) &&
      (!Array.isArray(size) || size.length === price.length),
    "Each serving needs a price",
  );
const catalog = identified(
  z.object({ id: token, name: text.min(1), visible: z.boolean().optional(), description: text.optional(), items: identified(item) }),
);
const news = identified(
  z.object({
    id: token,
    title: text.min(1),
    date: text,
    conditions: text.optional(),
    price: text.optional(),
    startsAt: z.iso.datetime().optional(),
    endsAt: z.iso.datetime().optional(),
    summary: text,
    detail: text,
    photo: photo.optional(),
  }),
);
const hour = z.number().int().min(0).max(23);

export const snapshotSchema = z.object({
  schemaVersion: z.literal(1),
  version,
  id: z.enum(["bar", "italia"]),
  name: text.min(1),
  kind: text,
  city: text.optional(),
  card: text.min(1),
  logo: document("png|webp"),
  hero: photo,
  heroAlt: text,
  aboutPhoto: photo.optional(),
  aboutAlt: text.optional(),
  intro: text,
  story: text,
  text,
  feature: text,
  featurePhoto: photo.optional(),
  detail: text,
  imageFocus: z.record(token, z.object({
    x: z.number().int().min(0).max(100),
    y: z.number().int().min(0).max(100),
  })).optional(),
  imageWidths: z
    .record(token, z.number().int().min(961).max(16000))
    .default({}),
  gallery: identified(z.object({ id: token, photo, alt: text, caption: text.optional() })),
  contentDrafts: z.object({
    gallery: z.array(z.record(z.string(), z.unknown())).optional(),
    promos: z.array(z.record(z.string(), z.unknown())).optional(),
    events: z.array(z.record(z.string(), z.unknown())).optional(),
  }).optional(),
  menuTitle: text.optional(),
  menuNote: text.optional(),
  drinksNote: text.optional(),
  menu: catalog,
  drinks: catalog,
  catalogDrafts: z.object({ menu: draftCatalog.optional(), drinks: draftCatalog.optional() }).optional(),
  pdf: document("pdf").optional(),
  drinksPdf: document("pdf").optional(),
  order: z
    .array(z.enum(sections))
    .refine((keys) => keys.length === new Set(keys).size, "Duplicate sections"),
  modules: z.record(z.string(), z.boolean()),
  news: z.object({ promos: news.optional(), events: news.optional() }),
  contacts: z.object({
    address: text.optional(),
    phone: text.optional(),
    hours: z.array(text),
    email: z.email().optional(),
    mapUrl: z.url({ protocol: /^https$/ }).optional(),
    vk: z.url({ protocol: /^https$/ }).optional(),
  }),
  booking: z.object({
    enabled: z.boolean(),
    weekday: hour,
    weekend: hour,
    end: z.number().int().min(1).max(24),
    minutes: z.array(z.number().int().min(0).max(59)),
  }),
});

export function mediaNames(snapshot) {
  const photos = [
    snapshot.hero,
    snapshot.aboutPhoto,
    snapshot.featurePhoto,
    ...snapshot.gallery.map((entry) => entry.photo),
    ...[...snapshot.menu, ...snapshot.drinks].flatMap((category) =>
      category.items.map((item) => item.photo),
    ),
    ...[...(snapshot.news.promos ?? []), ...(snapshot.news.events ?? [])].map(
      (entry) => entry.photo,
    ),
  ].filter(Boolean);
  const images = photos.flatMap((key) => [
    key + ".webp",
    ...(Object.hasOwn(snapshot.imageWidths, key)
      ? [160, 480, 960].map((width) => key + "-" + width + ".webp")
      : []),
  ]);
  return new Set(
    [snapshot.logo, snapshot.pdf, snapshot.drinksPdf, ...images].filter(
      Boolean,
    ),
  );
}
