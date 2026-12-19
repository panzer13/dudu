# Connector icons

The logos in this folder only tell services apart: on the connectors page, and on every collected record (the picture before its title; the phone has the same ones as image sets, rendered by `scripts/render-connector-icons.mjs`). The marks belong to their owners; the licence of the sets below covers the files, not the marks.

- The catalog's services: `notion`, `gmail`, `googlecalendar`, `googledrive`, `linear`, `atlassian`, `github`, `gitlab`, `sentry`, `supabase`, `vercel`, `airtable`: SVG Logos (https://github.com/gilbarbara/logos, CC0 1.0), taken from `@iconify-json/logos` 1.2.19. `canva`: devicon (https://github.com/devicons/devicon, MIT).
- The other common services, collected by `scripts/collect-brand-logos.mjs` (2026-11-07):
  - SVG Logos (CC0 1.0): `slack`, `microsoftteams`, `linkedin`, `salesforce`, `zoom`, `jira`, `confluence`, `dropbox`, `paypal`, `shopify`, `zendesk`, `discord`, `telegram`, `whatsapp`, `asana`, `trello`, `figma`, `datadog`, `pagerduty`, `x`, `googlemeet`.
  - Simple Icons 16.36.0 (https://github.com/simple-icons/simple-icons, CC0 1.0), one colour, drawn in the brand's own: `stripe`, `hubspot`, `intercom`, `mailchimp`, `qq`, `wechat`, `alipay`, `icloud`, `protonmail`.
  - `dingtalk`: Ant Design Icons (https://github.com/ant-design/ant-design-icons, MIT), `dingtalk-circle-filled`, in #3296FA. `wecom`: TDesign Icons (https://github.com/Tencent/tdesign-icons, MIT), `logo-wecom-filled`, in #0082EF. Both through Iconify (https://iconify.design).
  - `lark`: Wikimedia Commons, "File:Lark Suite logo 2022.png" (public domain, trademarked), cropped to the mark.
  - `ego`, `cua`: neither has a CC0 mark of its own, so each is its own macOS app icon (`ego lite.app`, `CuaDriver.app`), cropped to the mark the same way as Lark's (owner, 2026-12-02: "直接去我电脑里面取这个图标吧，不要自己画", after a hand-approximated `ego.svg` — sourced 2026-11-21 from a website SVG believed to match the app icon — turned out not to). Both marks belong to their owners; `APP_ICONS` in the script.

Which name is taken for which service is `host/assistant/connectors/brands.mjs`. A custom connector that is just "a browser", and Pencil, use Lucide symbols (ISC), drawn in the code.
