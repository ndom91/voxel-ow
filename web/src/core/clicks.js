// Click priority between the features that pick on the map. A feature whose
// picker hits on a click's pointerup claims the event; features that look
// at the same event later skip it, so nothing behind the hit opens.
// Order (fixed): planes -> vehicles -> bus stops -> landmarks; planes
// listen first because features/air is set up before the others.
const taken = new WeakSet();

export const claimClick = (e) => { taken.add(e); };
export const clickClaimed = (e) => taken.has(e);
