# ResearchWeave Collect

Browser extension for **ResearchWeave**, a desktop application for academic
qualitative research.

It collects posts and comments from Facebook groups you belong to and hands them to
the ResearchWeave application running on your own computer, where you code and
analyse them.

**It requires the ResearchWeave desktop application.** On its own the extension does
nothing: it sends what it collects to the application on `127.0.0.1:8765` and
contacts no server of its own.

## What it does

- Works only on `facebook.com/groups/` pages that you open yourself, with your own
  account.
- Collects, for each post and comment, the text, the author, the thread and the date.
- Opens the comments of each post so replies can be read, and works through the group
  over the date range you choose.
- Replaces names in the text with stable placeholders such as `[user3]`, unless the
  Collection is set to keep real names.
- Captures media only if the Collection is set to capture media.
- Resumes on its own if the page navigates away during a collection.

## What it does not do

- It does not post, comment, react, vote, or send messages or friend requests.
- It does not read pages outside the groups you open.
- It contains no analytics, no advertising and no tracking.
- It sells nothing and transfers nothing to third parties.

## Who it is for

Researchers running studies with their own ethical and institutional authorisation,
on groups they already have access to. Keeping real names and capturing media are
explicit choices, made per study, to be made only when your consent or ethics
approval covers them.

## Browsers

| Browser | How it is installed | Source |
|---|---|---|
| Chrome | Chrome Web Store | [`chrome/`](chrome) in this repository |
| Firefox | Signed `.xpi` distributed by the project | Maintained separately by the project |

## Source

[`chrome/`](chrome) holds the Chrome extension exactly as submitted to the Chrome
Web Store. To run it from source:

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top right). It has to stay on: since Chrome 134 an
   unpacked extension is disabled when that switch is off.
3. **Load unpacked**, and choose the `chrome/` folder.

The Firefox build shares the same `content.js`, `background.js` and `popup.*`; only
the manifest differs (`background.scripts` instead of `background.service_worker`,
plus `browser_specific_settings`).

## Privacy

[Privacy policy](https://sergiovacuette.github.io/ResearchWeave/)

## Support

Open an issue in this repository, or write to the address in the privacy policy.

---

Not affiliated with, endorsed by, or connected to Meta or Facebook.
