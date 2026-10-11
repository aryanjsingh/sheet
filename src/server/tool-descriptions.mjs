// Tool descriptions: the rules, defaults and warnings an agent needs for each tool.
// Input schemas live in tool-schemas.json.
export const DESCRIPTIONS = {
  open_file: 'Opens a Sheet file by its ID or a Copy link URL. A link to boards or layers opens their current page and returns selectedNodes with exact IDs, names and artboard IDs; use those IDs with get_node_info, get_tree_summary or get_screenshot. An optional pageId opens that page even if the file is already open. Returns get_basic_info plus selectedNodes for selection links. Links resolve against this computer’s files; they do not grant access or fetch a remote document.',
  list_files: 'Lists the Sheet files the user has open, followed by recently used files. Timestamps may be missing for files outside the active workspace.',
  create_file: 'Creates a new Sheet file and returns its ID. To work in it, call open_file with that ID.',
  create_page: 'Creates a page in the file and returns its ID. Use the returned pageId in later tool calls to work on the new page.',
  rename_pages: 'Renames one or more pages: sets the name shown in the page list. It does not change which page the user is viewing. Rename several pages in one call.',
  get_basic_info: `Returns the essential context of the current design: file name, page name, node count, artboards and their sizes, font families in use, and a compact list of design tokens.
Call get_basic_info first to understand what is on the canvas.
- Without a fileId, the file the user is viewing is used.
- Pass pageId to inspect a specific page; leave it out for the page the user is viewing.
- worldX/worldY give a node's position on the canvas.
- worldX/worldY/width/height are null when size or position depends on layout (fit-content, flex children) and the node hasn't been measured (the page is inactive).
- pages lists every page in the file; the one marked isActive is what the user sees and controls, and it can change while you work if the user switches pages.
- You can work on other pages without disturbing the user by passing their pageId to page-scoped tools (create_artboard, export, get_basic_info); tools that take a nodeId work on whichever page that node is on.`,
  get_selection: 'Returns details of the selected nodes: IDs, names, component types, sizes and the artboard each belongs to. Without a fileId, the file the user is viewing is used.',
  get_node_info: `Returns details of one node by ID: size, visibility, lock state, parent, child IDs, text content (for Text nodes), and its position on the canvas (worldX/worldY) and within its parent (x/y).
- Image fills are read with get_fill_image; SVG layers are read with get_jsx.
- x/y/worldX/worldY/width/height are null when size or position depends on layout (fit-content, flex children) and the node hasn't been measured (the page is inactive).
- Returns an error if the node doesn't exist.`,
  get_children: `Returns the direct children of a node.
- Each child comes with its ID, name, component type, number of children, and its position on the canvas (worldX/worldY) and within the parent (x/y).
- x/y/worldX/worldY are null when position depends on layout (fit-content, flex children) and the node hasn't been measured (the page is inactive).
- Returns an error if the node doesn't exist.`,
  get_screenshot: 'Captures a screenshot of a node by ID and returns it as base64 image data. Images are capped automatically to fit API size limits. The default 1x scale is enough to check layout, spacing and appearance; use scale=2 only to read small text or inspect fine detail. For more resolution, capture child nodes instead.',
  get_jsx: 'Returns JSX for a node and everything inside it, styled with Tailwind CSS classes (the default) or with inline styles.',
  get_tree_summary: `Returns a compact text outline of a node's subtree.

- An indented tree with each node's component type, name, ID and size.
- A size shows as '?' when it depends on layout and the node hasn't been measured.
- Far cheaper than get_jsx for understanding structure; use it to orient yourself before looking at specific nodes.
- Returns an error if the node doesn't exist.`,
  get_computed_styles: 'Returns the computed CSS styles of one or more nodes, as a map from node ID to a CSS properties object. Batch several nodes in one call.',
  get_fill_image: 'Reads the image of a node with an image fill and returns it as base64 JPEG data prepared for AI use. Large images are resized to fit API size limits; the original image URL is included in the metadata if you need the full-quality file. Returns an error if the node doesn\'t exist, or a message if the node has no image fill or is an SVG (use get_jsx for SVGs).',
  find_nodes: `Finds nodes by computed style and/or text content: useful for locating everything that uses a given token, literal value or piece of copy before a bulk update. Searches every page in the file by default. Pass pageId to search one whole page, or nodeId to search a node and its descendants; nodeId wins over pageId. Pass \`filters\`, \`textValue\`, or both (combined with AND).
\`filters\` are \`{ styleName, styleValue }\` matchers combined with AND (color is X AND fontSize is Y). \`styleValue\` can be a literal ("#ff0000", "16px") or a token ("--color-primary"). Both fields accept "*" wildcards, and colors match when they are equivalent. Searching a literal color also finds places where it is used through a token (reported as the \`var(--token)\` reference), so to move a raw color onto a token you can search for the color directly. Leave out one field to match any property or any value.
\`textValue\` matches the content of Text nodes, case-insensitively, with "*" wildcards anchored to the whole value ("Submit", "Get *", "*started*").
Each result has the node's ID, name and component plus a \`matched\` array of the \`{ styleName, styleValue }\` / \`{ textValue }\` entries that satisfied the query; for a color or token found inside a composite value (a gradient or border), \`styleValue\` is the matching fragment, not the whole value.`,
  list_comment_threads: 'Lists the visible comment threads in the open file as short summaries. A comment thread is a conversation pinned to a node: a first message and its replies, each with an author, plus an "open" or "resolved" status. Only open (unresolved) threads are listed by default. Call this first to find relevant discussion, then get_comment_thread for the full replies. When you have fully addressed a thread\'s feedback, mark it done with set_comment_thread_status. Filters: page, node, status, author, search, sort and pagination. User ID filters accept "current-user" for the signed-in user. Deleted threads and messages are never returned.',
  get_comment_thread: 'Returns everything about one visible comment thread: its open/resolved status, all replies, reactions, attachments, page and pinned-node context. Works for any status. Call list_comment_threads first if you don\'t already know the commentThreadId. Deleted threads and messages are never returned.',
  list_comment_thread_authors: 'Lists everyone who started a comment thread or wrote a visible message in the open file, with user ID, display name, activity counts and time of last activity. Use it to turn a person\'s name into a userId before filtering list_comment_threads by participantUserId or threadAuthorUserId. Deleted threads and messages are never counted.',
  set_comment_thread_status: 'Sets one comment thread\'s status to "resolved" or "open". Resolve a thread once its feedback has been fully addressed in the design; that is how review comments are marked done. Reopen a resolved thread if more work turns out to be needed. Find the commentThreadId with list_comment_threads or get_comment_thread.',
  get_font_family_info: 'Tells you whether font families are available to the user and lists every weight and style in each family. Looks up fonts installed on the user\'s machine and on Google Fonts.',
  get_guide: 'Reads a detailed guide on one topic. Call it with topic "sheet-mcp-instructions" before using the other Sheet tools for best results. Other topics: "mobile-status-bar", "figma-import", "image-generation".',
  export: 'Exports nodes as image or video files. Keep the default export settings unless the user asks for something else.',
  export_combined_pdf: 'Exports several nodes into one PDF file, one page per node. Pages are ordered by position on the canvas (top to bottom, then left to right). Use this instead of "export" when the user wants the nodes merged into a single PDF rather than separate files. The quality and resampling used are the highest found in the nodes\' own PDF export settings.',
  write_html: `IMPORTANT: Write incrementally. The user watches you build on the canvas in real time, so show visible progress every few seconds.
Each write_html call should create one visual item: a header, one list row, a button bar or a paragraph block.
Build even simple components step by step: a card is its container/header, then each row, then the footer.
IMPORTANT: Reuse existing layers by cloning rather than rebuilding them: \`<x-sheet-clone node-id="A-01" style="..." />\`.
For repeated elements, create the container first, then add each item with its own write_html call into it, or duplicate the first child with duplicate_nodes.

HTML and CSS rules:
- Always use inline styles (style="..").
- Keep things consistent by using design tokens as CSS variables when the file has them.
- Every Google Font and every font installed on the machine can be used in font-family.
- Every CSS color format works: hex, rgb(a), hsl(a), oklch, oklab and so on.
- Use flex as the main layout mode. Flexbox, padding and gap are Sheet's core layout tools.
- Absolute positioning is fully supported; use it for decorative elements. Don't cover a whole artboard with one absolute element, because it blocks the cursor from reaching what's underneath.
- Do NOT use margin, display: inline, display: grid or HTML tables. Space things with padding and gap.
- display: block is fine for simple elements (text, decorative shapes) but not for layout containers.
- Assume border-box sizing everywhere.
- Use <pre> or white-space: pre for code blocks and indented text.
- Do NOT use emoji as icons. Use SVG icons or images.
- Rich text isn't supported: a code snippet should be one element with a single text color and pre whitespace.
- Name layers in the layer tree with the layer-name attribute, e.g. <div layer-name="Hero">.
- Local images MUST be absolute paths in an img starting with sheet-asset://, e.g. <img src="sheet-asset:///Users/name/image.svg">.
- For images, read the "image-generation" guide.`,
  create_artboard: `
Creates a new artboard (a top-level frame) on the canvas.
- Returns the node ID; add content to it with write_html({mode:'insert-children'}).
- Set the artboard's size and styles with the styles property.
- Artboards default to \`display: "flex", flexDirection: "column"\`.
- The artboard is always placed in the best free spot on the canvas.
- Pass pageId to create it on a specific page; leave it out for the page the user is viewing.
- Unless the user gives a size, use one of the default sizes below.

**Default sizes by device** (when the user doesn't give a size):
  - **Desktop**: 1440 x 900px
  - **Tablet**: 768 x 1024px
  - **Mobile**: 390 x 844px. Include a status bar at the top: read \`get_guide({ topic: "mobile-status-bar" })\` for markup to paste, and don't draw one by hand.

The suggested device height only sets the scene and shows how much fits above the fold. When you finish, if content is clipped, set the artboard to \`height: "fit-content"\` with update_styles instead of guessing a new fixed height.
`,
  delete_nodes: `Deletes one or more nodes from the design, along with all their descendants.
IMPORTANT: If you think a node has the wrong parent, check with get_node_info before deleting it.`,
  set_text_content: 'Sets the text of one or more Text nodes; it only works on nodes whose component type is "Text". Use it instead of write_html replace when only the text changes. Update several nodes in one call.',
  rename_nodes: 'Renames one or more layers: sets the name shown in the layer tree. Names over 50 characters are cut short. Rename several layers in one call.',
  update_styles: `Updates styles on one or more nodes; use it for targeted style changes. Design tokens work as CSS variables. Update several nodes in one call.
- Setting top / left on an artboard moves it on the canvas.
- Styles that have no effect in a node's context are dropped instead of applied; their keys come back under ignoredStyles.`,
  duplicate_nodes: 'Duplicates one or more nodes, deep-copying each one with all its descendants. Duplicated artboards are placed in empty space so they don\'t overlap. Returns the source and new node IDs plus a descendantIdMap from every original descendant ID to its copy. Since you already know the source tree, you can use that map to address any copied node right away (to call set_text_content, for example) without looking anything up.',
  move_nodes: `Moves one or more existing nodes. Node IDs stay the same, so the references you hold keep working. Prefer this to duplicating and deleting, or to rewriting HTML, when you only want to reposition or reparent layers.

Each move takes one of two shapes:
1. Relative to a sibling: { nodeId, before: siblingId } or { nodeId, after: siblingId }. The new parent is the sibling's parent.
2. Into a parent: { nodeId, parentId, index? }. The node goes to position index under parentId, or to the end if index is left out. index is clamped to [0, childCount]; use 0 for first. parentId: 'root' is a shortcut for the root of the page the node is on now.

Use shape 1 when you already know a neighbor, and shape 2 to move into a specific parent (or to the end of one).

Notes:
- Moves are applied in order; later moves in a batch see the earlier ones.
- In flex or flow parents this changes the visual order. In freeform parents it changes stacking (the last child is drawn on top) and doesn't move the node on the canvas.
- When a node moves to a new parent, Sheet may adjust layout-related styles (such as width/height set to fill the available space) so the node doesn't collapse to zero size there.
- Nodes can be moved between pages.
- You can't move the root, move into a node that can't have children, or move a node inside itself or its own descendants. For before/after, the sibling can't be the node being moved.
Returns the resolved parentId and index of each successful move, plus affectedParents: the final children list of every parent whose order changed (sources and destinations, without duplicates). Use affectedParents to update your picture of the tree without calling get_children again.`,
  finish_working_on_nodes: `MUST be called when you finish working.
Removes the working indicator from the artboards you were editing.

Call it with no arguments to release every indicator at once, or pass specific artboard IDs to release only those. Prefer passing specific artboard IDs, so you work well alongside other agents.`,
  get_tokens: 'Lists the file\'s design tokens (colors, spacing, typography and so on).',
  create_tokens: `Creates one or more design tokens. Each entry needs \`type\`, \`name\` and \`value\`.
To alias another token, use \`var(--other-token)\` as the value.
Returns one \`{name, result: "created"}\` (or \`{result: "error", message}\`) per entry.
Order matters. For color tokens, define semantic colors before palette colors: neutrals first, then primary, secondary and accent colors. Define every other token type by value size, smallest first.
Reuse existing design tokens before creating new ones.
`,
  set_tokens: `Updates or deletes existing design tokens by their full CSS variable name. Each entry needs \`name\`; \`newName\`, \`value\` and \`delete\` are optional.
- Rename: set \`newName\`.
- Change the value: set \`value\`. Use \`var(--other-token)\` to alias.
- Delete the token: set \`delete: true\`.
Returns one result per entry; errors for individual entries are reported inline.`,
};
