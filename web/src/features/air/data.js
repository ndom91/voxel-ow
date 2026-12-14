// Small lookup tables for the planes: the airline stripe colour (by ICAO
// airline code, the first three letters of the callsign) and readable
// aircraft type names (by ICAO type designator).

// Livery accent per airline; unknown airlines get the ink stripe.
const AIRLINE_COLORS = {
  DLH: [249, 176, 0], // Lufthansa yellow
  CLH: [249, 176, 0], // Lufthansa CityLine
  LHX: [249, 176, 0],
  DLA: [249, 176, 0], // Air Dolomiti
  CFG: [255, 196, 0], // Condor
  EWG: [168, 26, 92], // Eurowings
  EWE: [168, 26, 92],
  OCN: [0, 63, 110], // Discover
  TUI: [0, 112, 204],
  RYR: [7, 53, 144], // Ryanair
  RUK: [7, 53, 144],
  EZY: [255, 102, 0], // easyJet
  EJU: [255, 102, 0],
  WZZ: [198, 0, 126], // Wizz Air
  BAW: [33, 72, 152],
  AFR: [0, 38, 84],
  KLM: [0, 161, 222],
  SWR: [226, 0, 26],
  AUA: [226, 0, 26],
  BEL: [0, 52, 120],
  SAS: [0, 32, 91],
  FIN: [0, 50, 160],
  IBE: [212, 0, 37],
  THY: [200, 16, 46],
  PGT: [252, 196, 0], // Pegasus
  UAE: [200, 16, 46],
  QTR: [92, 6, 44],
  ETD: [189, 139, 19],
  SIA: [244, 164, 0],
  CPA: [0, 101, 100],
  UAL: [0, 51, 160],
  DAL: [195, 17, 48],
  AAL: [0, 120, 210],
  ACA: [216, 30, 5],
  LOT: [17, 57, 123],
  ITY: [0, 72, 153],
  TAP: [0, 140, 69],
  ELY: [0, 56, 147],
  FDX: [77, 20, 140],
  UPS: [100, 65, 23],
  DHK: [255, 204, 0],
  BCS: [255, 204, 0],
};
export const airlineColor = (callsign) => AIRLINE_COLORS[String(callsign || "").slice(0, 3)] || null;

// ICAO type designator -> name. Others fall back to adsbdb's manufacturer and type.
const TYPES = {
  A19N: "Airbus A319neo", A20N: "Airbus A320neo", A21N: "Airbus A321neo",
  A318: "Airbus A318", A319: "Airbus A319", A320: "Airbus A320", A321: "Airbus A321",
  A332: "Airbus A330-200", A333: "Airbus A330-300", A338: "Airbus A330-800", A339: "Airbus A330-900",
  A343: "Airbus A340-300", A346: "Airbus A340-600", A359: "Airbus A350-900", A35K: "Airbus A350-1000",
  A388: "Airbus A380-800", BCS1: "Airbus A220-100", BCS3: "Airbus A220-300",
  B737: "Boeing 737-700", B738: "Boeing 737-800", B739: "Boeing 737-900", B38M: "Boeing 737 MAX 8", B39M: "Boeing 737 MAX 9",
  B744: "Boeing 747-400", B748: "Boeing 747-8", B752: "Boeing 757-200", B763: "Boeing 767-300", B764: "Boeing 767-400",
  B772: "Boeing 777-200", B77W: "Boeing 777-300ER", B77L: "Boeing 777-200LR", B778: "Boeing 777-8", B779: "Boeing 777-9",
  B788: "Boeing 787-8", B789: "Boeing 787-9", B78X: "Boeing 787-10",
  E170: "Embraer 170", E175: "Embraer 175", E190: "Embraer 190", E195: "Embraer 195", E290: "Embraer E190-E2", E295: "Embraer E195-E2",
  CRJ9: "Bombardier CRJ900", CRJ7: "Bombardier CRJ700", DH8D: "De Havilland Dash 8-400", AT76: "ATR 72-600", AT75: "ATR 72-500",
};

/** Readable type: the table, else adsbdb's "Airbus A320 271NSL", else the designator. */
export function typeName(icao, ac) {
  if (icao && TYPES[icao]) return TYPES[icao];
  if (ac?.manufacturer && ac?.type) return `${ac.manufacturer} ${ac.type}`;
  return icao || null;
}
