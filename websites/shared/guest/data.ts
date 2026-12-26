export type Entry = [
  string,
  string,
  string | string[],
  string | number[],
  (string | undefined)?,
  string?,
];
export type Category = Record<string, { name: string; description?: string; items: Entry[] }>;
export type VenueId = "bar" | "italia";
export type Venue = {
  id: VenueId;
  imageFocus?: Record<string, { x: number; y: number }>;
  imageWidths: Record<string, number>;
  modules: Record<string, boolean>;
  name: string;
  hero: string;
  heroAlt: string;
  aboutPhoto?: string;
  aboutAlt?: string;
  city?: string;
  kind: string;
  card: string;
  menuTitle?: string;
  menuNote?: string;
  drinksNote?: string;
  logo: string;
  intro: string;
  story: string;
  text: string;
  feature: string;
  featurePhoto?: string;
  detail: string;
  photos: string[];
  captions: string[];
  menu: Category;
  drinks: Category;
  pdf?: string;
  drinksPdf?: string;
  order: string[];
  news: Record<
    string,
    {
      title: string;
      date: string;
      summary: string;
      conditions?: string;
      price?: string;
      detail: string;
      photo?: string;
    }[]
  >;
  contacts: {
    address?: string; phone?: string; hours: string[]; vk?: string; email?: string; mapUrl?: string;
  };
  booking: {
    enabled: boolean;
    weekday: number;
    weekend: number;
    end: number;
    minutes: number[];
  };
};
export const photo = (file: string, assetBase = "/assets/") =>
  assetBase + encodeURIComponent(file) + ".webp";
