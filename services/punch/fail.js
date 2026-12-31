/** An error the person may read. `code` goes into the list of refused tries. */
export const fail = (status, message, code) => Object.assign(new Error(message), { status, code });
