// Text from agents and from the command line, on its way to a terminal or SQL.

/** Without the characters that could move the cursor or hide text. */
export const plain = (text: string) => text.replace(/(?!\n)\p{C}/gu, '\u{FFFD}')

export const sql = (text: string) => `'${text.replaceAll("'", "''")}'`
