import type { APIRoute } from "astro";
import { asset } from "../../../../shared/guest/page.mjs";
export const GET: APIRoute = ({ params }) => asset("italia", params.name);
