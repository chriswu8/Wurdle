/* Runtime config, loaded before app.js.

   WURDLE_API_BASE controls where the front-end sends API requests:
   - "" (empty)  => same-origin. This is correct for normal browser use and for
                    playing over the LAN at http://<PC-IP>:3000 — requests are relative.
   - "http://<PC-IP>:3000" => used ONLY inside the packaged Android app, whose pages
                    load from a bundled localhost origin and so need an absolute URL to
                    reach the server. The mobile build step overwrites this value. */
window.WURDLE_API_BASE = '';
