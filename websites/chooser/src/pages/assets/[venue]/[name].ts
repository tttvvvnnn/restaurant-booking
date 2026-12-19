import type { APIRoute } from "astro";
import { chooserAsset } from "../../../../../shared/guest/page.mjs";
export const GET: APIRoute = ({ params }) =>
  chooserAsset(params.venue, params.name);
