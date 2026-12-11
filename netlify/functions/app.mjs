// The website: login page, dashboard and its buttons.
import {handleRequest} from "./lib/core.mjs";

export default async req => handleRequest(req);

export const config = {
  path: ["/", "/unlock", "/lock", "/callback", "/kite/login", "/icon-180.png", "/api/*"],
};
