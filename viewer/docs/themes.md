# Viewer themes

The viewer can share one interface across catalogs while an operator supplies its branding and appearance. A theme changes the site's name, mark, tagline and colors. Catalog definitions and connected adapters continue to own data meaning, coverage, availability and query behavior.

Set `DDK_VIEWER_THEME_CONFIG` to an absolute path to a local JSON file before starting the viewer. The server reads that file once, on its first page request. Restart the server after changing it. With no file configured, the viewer is the DDK Data Warehouse, with its octopus logo and the Grove palette.

```json
{
  "palette": "grove",
  "brand": {
    "name": "River records",
    "mark": "rr",
    "tagline": "Watershed observatory"
  }
}
```

`palette` colors the whole site, in light and dark. It accepts `grove`, `plum`, `harbor` or `newsprint`, the four themes in the [style guide](style-guide.md). Pages open light. Readers can choose dark or their device's setting at the foot of each page, and the choice is kept in their browser.

Every section and field is optional. Omitted values use the defaults in `src/lib/theme.ts`.

The brand name allows up to 64 characters, the mark up to eight, and the tagline up to 100. All are plain text. The tagline shows under the name in the header; without one, nothing does. A site with its own name also gets a front page headline that doesn't mention government. The file is limited to 16 KiB. A site with its own name does not show the octopus. A theme does not change the line at the foot of each page that says who makes the product, or the browser-tab icon. Unknown keys and malformed values are refused. Themes do not accept scripts, remote assets, dataset identifiers or behavior switches.

`colors`, `fonts` and `layout` styled the old viewer only. A file that still has them keeps working, and they change nothing.
