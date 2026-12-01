// Postiz's timer() without the wait: its retry loops sleep 5 s between attempts,
// which only slows the tests. What each attempt sends and gets is unchanged.
export const timer = () => Promise.resolve();
