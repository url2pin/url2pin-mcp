// The hosted server comes in two editions, at two addresses.
//
//   /mcp       "directory": the one listed in assistant directories. Eight tools, none of which makes
//              an image. Anthropic's Software Directory Policy (section 4.B, 2026-10-27) does not accept
//              connectors that "use AI models to generate images", and URL2Pin's pins are AI images, so
//              the two tools that make pins are left out here. People make pins in the URL2Pin app and
//              use the assistant to pick boards, schedule, review and cancel.
//   /all/mcp   "all": every tool, including making pins. For people who add the server by hand. Not
//              submitted to any directory.
//
// The directory rules also ask that a tool description says what the tool does and does not tell the
// assistant how to behave. The shared descriptions in src/tools.js were written for the local server
// and include a few such lines ("Confirm the times with the person before calling this"), so the
// directory edition carries its own, plainer descriptions for the tools where that matters.

export const IMAGE_TOOLS = ['generate_pins', 'check_pins'];

const CREATE_PAGE = 'https://url2pin.com/urltopin';

export const DIRECTORY_INSTRUCTIONS =
  'URL2Pin schedules Pinterest pins. Pins are made in the URL2Pin app (https://url2pin.com) and appear here as drafts. ' +
  'list_drafts shows them, suggest_boards shows which board fits each one, and schedule_pins schedules them. ' +
  'schedule_pins only schedules, at least 10 minutes ahead; it never posts a pin instantly. ' +
  'Without a board_id it puts each pin on the board that fits it best and creates one new board for pins that fit none.';

/** Plain "what it does" descriptions for the directory edition. Tools not listed keep their own. */
export const DIRECTORY_DESCRIPTIONS = {
  list_drafts:
    'Lists the newest draft pins on the account, newest first. Drafts are pins made in the URL2Pin app that are not necessarily posted yet. ' +
    'Each one shows whether that image is already scheduled or posted.',
  list_boards: 'Lists the connected Pinterest accounts and their boards, with each board\'s board_id.',
  suggest_boards:
    'Picks the best Pinterest board for each draft pin by comparing what the pin is about with each board\'s name and description, ' +
    'the same matching URL2Pin\'s own scheduler uses. Each pick is a sure match, a weak match, or none. Nothing is scheduled.',
  schedule_pins:
    'Schedules draft pins (image URLs from list_drafts) to Pinterest, spaced out over time. ' +
    'With a board_id they all go on that board. Without one, each pin goes on the board that fits it best (sure matches only), ' +
    'and when some pins fit none of the boards, one new board is created for them on Pinterest, named after what they are about ' +
    '(new_board_if_none: false turns that off). Pins that still fit nothing stay as drafts and are listed in the result. ' +
    'The first pin goes out at start_at, the next one hours_between later, and so on. Pins are only scheduled, never posted instantly, ' +
    'and can be cancelled until they go out. Up to 20 pins per call.',
};

/** Result text that names a tool this edition does not have. */
const DIRECTORY_TEXT_FIXES = [
  ['No draft pins yet. Use generate_pins to make some.', `No draft pins yet. Make pins in URL2Pin at ${CREATE_PAGE} and they will appear here.`],
];

/**
 * @param {Array} tools from buildTools (src/tools.js)
 * @param {'directory' | 'all'} edition
 * @returns the tools this edition offers, with its descriptions
 */
export function toolsForEdition(tools, edition) {
  if (edition === 'all') return tools;
  return tools
    .filter((t) => !IMAGE_TOOLS.includes(t.name))
    .map((t) => ({
      ...t,
      description: DIRECTORY_DESCRIPTIONS[t.name] || t.description,
      handler: async (args) => {
        const out = await t.handler(args);
        let text = String(out.text ?? '');
        for (const [from, to] of DIRECTORY_TEXT_FIXES) text = text.split(from).join(to);
        return { ...out, text };
      },
    }));
}
