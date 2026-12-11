// The API's response shapes, declared once (deepening report 2026-12,
// next-seven #8). The API's DTO classes `implements` these, so `tsc` fails
// when a DTO and its wire shape disagree; api-client aliases them under its
// `Api*` names, and web, cli and landing import them instead of re-declaring.
export * from "./external-route";
export * from "./generation";
export * from "./route";
