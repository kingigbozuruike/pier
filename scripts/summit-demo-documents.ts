/**
 * Writes the Summit Office Development demonstration document set: the owner's program (Markdown and
 * PDF), the architect's schematic design narrative (PDF), the preliminary milestone schedule (CSV and
 * PDF), the approved trade directory (CSV), the project email and the trade reply bodies. One source
 * per document, so the PDF, the CSV and the email can never disagree about a week or a date.
 *
 * Run: npm run demo:summit-documents
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readAttachmentText } from "../src/server/gc-intake/attachment-text";
import { readBodyPackageTable } from "../src/server/gc-intake/body-packages";
import { markdownLines, textDocument, type DocumentLine } from "./lib/pdf-text-document";

const projectName = "Summit Office Development";
const jobReference = "SUM-104";

/** Project week 1 begins Monday 4 January 2027; every date in the set is derived from it. */
const weekOneUtc = Date.UTC(2027, 0, 4);
const weekDate = (week: number) => new Date(weekOneUtc + (week - 1) * 7 * 86_400_000).toISOString().slice(0, 10);

interface ProcurementPackage {
  code: string;
  name: string;
  scope: string;
  trade: string;
  phase: string;
  needByWeek: number;
  dependsOn: string;
  procurementStartWeek: number;
  leadWeeks: number;
  installCompleteWeek: number;
  leadBasis: string;
  note: string;
}

const packages: ProcurementPackage[] = [
  {
    code: "steel", name: "Structural steel framing", scope: "Structural steel framing and steel deck",
    trade: "structural_steel", phase: "Phase 1-2", needByWeek: 48, dependsOn: "", procurementStartWeek: 16, leadWeeks: 34,
    installCompleteWeek: 62, leadBasis: "After subcontract execution and approved shop drawings",
    note: "Mill order and fabrication follow the column sizes on the structural mill order list (gap ST-02)",
  },
  {
    code: "roofing", name: "Roof assembly", scope: "Roof assembly and roof accessories",
    trade: "roofing", phase: "Phase 1-2", needByWeek: 52, dependsOn: "steel", procurementStartWeek: 30, leadWeeks: 22,
    installCompleteWeek: 66, leadBasis: "After approved shop drawings and curb and dunnage details",
    note: "Podium and Level 5 terrace roofs follow steel over Levels 1-5; main roof follows topping out",
  },
  {
    code: "cooling", name: "Cooling equipment", scope: "Packaged cooling equipment and air handling",
    trade: "mechanical_hvac", phase: "Phase 2", needByWeek: 54, dependsOn: "", procurementStartWeek: 24, leadWeeks: 30,
    installCompleteWeek: 68, leadBasis: "After approved equipment submittals and a released load calculation",
    note: "Rooftop units and the chiller module are selected once the cooling load is released (gap ME-04)",
  },
  {
    code: "switchgear", name: "Electrical switchgear", scope: "Main electrical switchgear and distribution",
    trade: "electrical", phase: "Phase 1", needByWeek: 56, dependsOn: "cooling", procurementStartWeek: 26, leadWeeks: 30,
    installCompleteWeek: 60, leadBasis: "After the approved single-line diagram and the utility fault current letter",
    note: "The continuous bus rating waits for the utility letter (EL-05) and the mechanical loads (ME-04)",
  },
  {
    code: "glazing", name: "Curtain wall and glazing", scope: "Unitized curtain wall and storefront glazing",
    trade: "glazing", phase: "Phase 2", needByWeek: 58, dependsOn: "steel", procurementStartWeek: 30, leadWeeks: 28,
    installCompleteWeek: 78, leadBasis: "After delegated design approval and a successful mock-up",
    note: "Delegated design starts from the performance specification in the design narrative (gap GL-08)",
  },
];

interface MilestoneRow {
  id: string;
  name: string;
  phase: string;
  week: number;
  note: string;
}

const milestones: MilestoneRow[] = [
  { id: "M-01", name: "Notice to proceed; base building construction start", phase: "Preconstruction", week: 1,
    note: "Owner issues NTP; project week 1 begins 2027-01-04" },
  { id: "M-02", name: "Foundations and below-grade structure complete", phase: "Phase 1", week: 16,
    note: "Drilled piers and the P-2 and P-1 slabs" },
  { id: "M-03", name: "Structural steel first delivery to site", phase: "Phase 1", week: 48,
    note: "Levels 1-3 framing only; balance follows in rolling releases" },
  { id: "M-04", name: "Electrical service energization", phase: "Phase 1", week: 60,
    note: "Switchgear set and utility energization before cooling startup" },
  { id: "M-05", name: "Podium and Level 5 terrace roofs dry-in", phase: "Phase 1", week: 58,
    note: "Low roofs close first so Levels 1-5 can be enclosed" },
  { id: "M-06", name: "Structural steel topping out, Levels 1-9", phase: "Phase 2", week: 62,
    note: "Deck complete; main roof can start" },
  { id: "M-07", name: "Main roof dry-in complete", phase: "Phase 2", week: 66,
    note: "Roofing complete except roof screen and access hatches" },
  { id: "M-08", name: "Cooling equipment startup and TAB complete", phase: "Phase 2", week: 68,
    note: "Requires energization at week 60" },
  { id: "M-09", name: "Curtain wall and storefront complete", phase: "Phase 2", week: 78,
    note: "Levels 1-9; tenant storefronts excluded" },
  { id: "M-10", name: "Phase 1 shell and core substantial completion", phase: "Phase 1", week: 86,
    note: "Levels 1-5 and the podium; owner target 2028-09-01" },
  { id: "M-11", name: "Phase 2 shell and core substantial completion", phase: "Phase 2", week: 96,
    note: "Levels 6-9 and the penthouse; owner target 2028-11-01" },
  { id: "M-12", name: "Final completion and closeout", phase: "Closeout", week: 102,
    note: "Owner target 2028-12-15" },
];

const ownerProgram = `# Summit Office Development
## Owner Project Program and Milestone Requirements

> SRD-2614-PGM-003 | Revision 3 | Issued 2026-12-11 | Supersedes Revision 2 (2026-11-20)

## 1. Purpose

This program states the owner's requirements for the base building at Summit Office Development. It
fixes the uses, areas, phasing and target milestones against which Breakwater Construction Group will
plan and report procurement. It is a program, not a construction document, and it does not authorize
fabrication, purchase or commitment.

## 2. Project summary

- Owner: Summit Ridge Development LLC, 440 Alder Street, Suite 900, Summit Ridge, Colorado
- Owner's representative: Cordelia Vance, Director of Development
- Architect of record: Halstead & Pike Architects
- Structural engineer: Vantage Structural Engineering
- Mechanical, electrical and plumbing engineer: Larkin & Reed Consulting Engineers
- Construction manager at risk: Breakwater Construction Group
- Site: 1180 Kestrel Parkway, Summit Ridge, Colorado. 1.42 acres, one existing two-storey building to be demolished

The project is a nine-storey Class A office tower over two levels of below-grade parking, with
ground-floor lobby and retail shell, second-floor conference and amenity space, and levels three
through eight as office floor plates. Level nine carries screened mechanical space and a terrace
open to tenants.

## 3. Area program

| Floor | Use | Gross area (sf) | Notes |
| --- | --- | --- | --- |
| P-2 | Parking | 46,800 | 118 stalls; access ramp from Kestrel Parkway |
| P-1 | Parking and service | 46,800 | 118 stalls; loading and trash rooms |
| L1 | Lobby, retail shell, service | 19,200 | Retail shells delivered as warm shell |
| L2 | Conference and amenity | 24,600 | Includes fitness and a 120-seat conference room |
| L3-L8 | Office | 187,200 | Six floors at 31,200 sf |
| L9 | Mechanical, terrace | 8,600 | Screened mechanical enclosure; 4,200 sf terrace |
| Total above grade | | 239,600 | |
| Total below grade | | 93,600 | |
| Parking stalls | | 282 | 236 below grade; 46 surface |

Floor-to-floor is 13 ft 4 in at L1 and 12 ft 6 in above. The typical bay is 30 ft by 30 ft. The lobby
runs two storeys with a feature stair to L2.

## 4. Phasing

| Phase | Scope | Handover |
| --- | --- | --- |
| 1 | Below-grade parking, foundations, Levels 1-5 shell and core, podium roofs | Phase 1 move-in |
| 2 | Levels 6-9 shell and core, penthouse, main roof, terrace | Phase 2 move-in |
| 3 | Tenant improvements by others; landlord fit-out of L2 by separate contract | After Phase 2 |

Phase 1 and Phase 2 are sequentially constructed with one tower crane. The owner will not accept a
revised phasing that moves the crane before topping out.

## 5. Target milestones

| Milestone | Target date | Contract basis |
| --- | --- | --- |
| Notice to proceed | 2027-01-04 | Project week 1 |
| Phase 1 shell and core substantial completion | 2028-09-01 | Lease commencement, anchor tenant |
| Phase 2 shell and core substantial completion | 2028-11-01 | Lease commencement, second tenant |
| Final completion and closeout | 2028-12-15 | Owner program |

The schedule attached to the design package expresses these dates as project weeks counted from
Monday 4 January 2027. A week number is Monday to Sunday; week 1 is the week of 2027-01-04.

## 6. Procurement expectations

The owner expects procurement to be planned against the milestones above, not after the design
development set is issued. Three points govern that expectation.

The packages the owner expects to procure for the base building are listed below. The week is the
required-on-site week counted from the notice to proceed, the date beside it is the Monday of that week, and
depends on names the package whose progress gates this one.

${packageProgramTable()}

- Package required-on-site dates in the attached schedule are owner requirements. A trade that cannot
  meet one is expected to say so with a reason and with what would change it.
- The owner will consider an alternative material, mill or supplier route that recovers a required-on-site
  date, including a cost premium, but only through a written recommendation from the construction manager
  with the technical and commercial conditions stated. The owner does not accept an award by omission.
- The owner expects a procurement register that shows, for every package, the required date, the current
  forecast, the basis of that forecast and any schedule exposure. A package with no confirmed forecast is
  reported as unknown, not as on schedule.

## 7. Design maturity and owner decisions

Schematic design is approximately 60 percent complete at the date of this program. The design narrative
carries the open items. The owner is responsible for the following decisions and will not delegate them:

- Acceptance of glazing solar heat gain and U values, which set the cooling load
- Approval of any cost premium for an alternate mill or supplier route
- Approval of the utility service agreement and the electrical service capacity
- Approval of any change to the phasing or the milestone dates in this program

The architect is responsible for design compliance. Neither the construction manager nor a trade may
approve an engineering change, a substitution or a scope reduction.

## 8. Sustainability and performance targets

- LEED Silver target under the owner's own assessment; certification is not a contract requirement
- Whole-building energy use intensity target of 46 kBtu/sf/yr
- Curtain wall solar heat gain coefficient 0.28 maximum and U value 0.32 maximum, subject to the owner's
  acceptance under section 7
- Roof assembly to meet a 30-year manufacturer warranty with a 20-year labor and material guarantee

## 9. Program assumptions and exclusions

- Parking structure is cast-in-place concrete; the tower above Level 1 is structural steel
- One tower crane is assumed for the whole structure
- The owner provides the utility service agreement and pays utility connection charges
- Tenant improvements, furniture, audiovisual and security systems are excluded from the base building
- The existing building demolition is in the enabling package and is not part of this program's milestones
- Quantities in trade documents are the trades' own. The owner has not verified any quantity

## 10. Document control

| Revision | Date | Change |
| --- | --- | --- |
| 0 | 2026-10-09 | Issued for feasibility |
| 1 | 2026-11-02 | Area program revised after zoning approval |
| 2 | 2026-11-20 | Milestones adjusted for the parking permit |
| 3 | 2026-12-11 | Program revised for the design package; schedule basis fixed at 2027-01-04 |

Issued by Summit Ridge Development LLC. Questions to Cordelia Vance, Director of Development.
`;

const architectNarrative = `# Summit Office Development
## Schematic Design Narrative and Outline Specification

> HPA-2614-SD-100 | Revision 0 | Issued 2026-12-15 | For preconstruction procurement only

Halstead & Pike Architects prepared this narrative to describe the design intent at the end of
schematic design and to state, discipline by discipline, what is resolved and what is not. It is not a
construction document. It does not authorize fabrication, purchase, or a binding price. Where a value is
marked provisional it is an assumption for planning, and it will change.

## 1. Basis of design

- Building: nine storeys over two levels of below-grade parking; 239,600 sf above grade
- Occupancy: Group B business above grade; Group M and A-3 uses within the ground-floor and L2 shells;
  Group S-2 parking below grade
- Construction type: Type II-A; protected steel frame with a cast-in-place concrete core and shear walls
  at Levels 1-5
- Height and area: 128 ft 6 in to the main roof; fully sprinklered under NFPA 13
- Energy code: 2024 International Energy Conservation Code, envelope and lighting provisions
- Structural: 2024 International Building Code with ASCE 7-22 load criteria
- Accessibility: 2010 ADA Standards with the owner's 2025 amendment

## 2. Structural

The tower is a structural steel frame on drilled pier foundations bearing on rock. Composite steel deck
with normal-weight concrete forms the floor system on composite beams at a 30 ft by 30 ft typical bay.
Lateral resistance comes from ordinary moment frames on the perimeter and the concrete core at Levels
1-5. Below Level 1 the structure is cast-in-place concrete.

Outline specification:

- Structural steel: ASTM A992 wide-flange shapes, ASTM A1085 hollow structural sections, ASTM A572
  Grade 50 plate; shop primed; AISC certified fabrication; erection tolerances to AISC 303
- Floor deck: 3 in composite deck, 6.5 in total slab, 4,000 psi normal-weight concrete
- Connections: delegated to the fabricator under the structural engineer's design criteria; special
  moment frame connections require prequalification
- Fire protection: spray-applied fire-resistive material on the frame; intumescent at exposed members

Design maturity: the grid, the bay and the lateral system are fixed. Member sizes are not. The mill order
list does not exist yet and the foundation design rests on two preliminary borings. Connection design is
delegated and cannot start until the structural engineer issues the criteria.

## 3. Mechanical

The building is served by variable air volume air handling with packaged rooftop equipment and a central
chilled water plant in the L9 penthouse. Four packaged rooftop units of approximately 90 tons each serve
Levels 3 through 9. One 160-ton air-cooled chiller with two 40-ton modules serves Levels 1 and 2, the
electrical rooms and the telecom rooms. Heating is by gas-fired unit heaters at the perimeter and
electric reheat at the terminal boxes.

Outline specification:

- Rooftop units: packaged VAV with economizer, DX cooling, gas heat, variable-frequency supply fans
- Chiller: air-cooled, modular, remote evaporator option, low ambient operation
- Distribution: galvanized rectangular duct; variable air volume terminal boxes with electric reheat
- Controls: direct digital control by others; the BAS vendor is the owner's separate contract
- Testing: commissioning by a third-party agent; total building TAB after startup

Design maturity: the basis of design is set and the equipment is sized on an assumed cooling load of 520
tons. That load is an assumption. The load calculation has not been run, the rooftop unit weights and
curb loads are approximate, and the selections are not final. The west elevation glazing performance
directly changes the load.

## 4. Electrical

The building is served at 12.47 kV primary by Summit Ridge Power and Light, stepped down through two
2,500 kVA transformers into a dual-ended 480Y/277 V main-tie-main switchgear lineup. A 1,500 kW diesel
generator serves life safety, the elevator and the telecom room. Distribution is busway at the core with
panelboards on each floor.

Outline specification:

- Service: two 2,500 kVA transformers, 12.47 kV primary, utility-owned to the service point
- Switchgear: 480Y/277 V main-tie-main, fully rated, with ground fault protection; bus rating provisional
- Generator: 1,500 kW diesel with a 2,000-gallon belly tank and a paralleling switchgear section
- Distribution: 400 A and 800 A busway risers; panelboards with metering per floor
- Lighting: LED throughout with daylight and occupancy controls; 0.72 W/sf lighting power density
- Fire alarm, telecom and security: delegated design by the owner's separate vendors; conduit and
  backboxes by the electrical trade

Design maturity: the single-line diagram is approximately 60 percent complete. The service capacity is
requested but not granted. The switchgear continuous bus rating depends on the utility fault current
letter and on the mechanical equipment loads, so the lineup cannot be released for manufacture.
The generator is shown at 1,500 kW as a planning value.

## 5. Roofing and envelope

The low roofs at the L2 podium and the L5 terrace are in Phase 1. The main roof at L9 is in Phase 2.
All roofs are 60-mil thermoplastic polyolefin membrane over polyisocyanurate insulation on a metal deck,
with tapered crickets to interior drains and scuppers. The L9 terrace is a paver-over-protected-membrane
assembly. A roof screen encloses the penthouse mechanical equipment.

Outline specification:

- Membrane: 60-mil TPO, heat welded, 30-year system warranty
- Insulation: two layers of polyiso, R-35 minimum, mechanically fastened through the deck
- Flashing and accessories: metal edge, counterflashing, expansion joints, roof hatches, fall protection
- Curbs and dunnage: rooftop unit curbs and dunnage by the roofing trade, sized by the structural engineer
- Access: two interior roof hatches and one exterior ladder at the west elevation

Design maturity: the assembly and warranty are set; the insulation thickness and the taper layout follow
the energy model and the drain locations, which are both provisional. Curb and dunnage criteria depend on
final rooftop equipment selections, so the roofing trade cannot finalize shop drawings yet.

## 6. Glazing and curtain wall

The tower envelope is a unitized curtain wall with a 1 in insulating glass unit and a low-e coating.
The ground floor is a storefront system at the lobby and the retail shells. The design intent is a
horizontal band window with 5 ft vision glass and a spandrel band at each floor.

Outline specification:

- Curtain wall: unitized, aluminum, thermally broken, 1 in IGU, laminated where required above the
  entry and at the terrace
- Performance: solar heat gain coefficient 0.28 maximum, U value 0.32 maximum, condensation resistance
  factor 50 minimum, water penetration tested to AAMA 501
- Storefront: 2 in thermal storefront at the lobby and retail; two storefront entrances and one service
  door
- Delegated design: the curtain wall trade designs the system, connections and anchors to the architect's
  performance specification and the structural engineer's criteria
- Mock-up: one two-storey mock-up including a corner, a spandrel band and the terrace door, tested before
  release to fabrication

Design maturity: design intent only. There are no elevations with mullion sizes, no performance
specification signed by the owner, and no acoustic requirement. The trade cannot price a like-for-like
system until the specification is issued.

## 7. Design maturity statement

| Discipline | Frozen | Not frozen |
| --- | --- | --- |
| Structural | Grid, bay, lateral system | Member sizes, mill order, connections |
| Mechanical | System type, arrangement | Load, selections, weights, curbs |
| Electrical | Voltage, main-tie-main | Bus rating, fault current, generator |
| Roofing | Membrane, warranty, taper | Insulation, curb and dunnage |
| Glazing | System type, IGU make-up | Performance values, mullions |

Structural and roofing are at the end of schematic design. Mechanical and electrical are at basis of
design, with the single line approximately 60 percent complete. Glazing is at design intent only, with
no elevations and no signed performance specification.

A package may be engaged in the market at this stage for a lead time, an availability statement and an
indicative price. It may not be engaged for a bid, a shop drawing release or an order.

## 8. Missing information and procurement gaps

The following items are open. The week is the project week by which the item is needed for the package
procurement to proceed on the schedule. Dates derive from project week 1 of Monday 4 January 2027.

| ID | Item | Week | Responsible | Affects |
| --- | --- | --- | --- | --- |
| GI-01 | Final geotechnical report | 8 | Owner (geotech) | Foundations |
| ST-02 | Column and beam sizing and mill order list | 12 | Structural engineer | Steel |
| ST-03 | Connection design criteria | 16 | Structural engineer | Steel, roofing |
| EL-05 | Utility fault current and service letter | 18 | Owner (utility) | Switchgear |
| ME-04 | Cooling load calculation and selections | 20 | MEP engineer | Cooling, switchgear |
| EN-06 | Owner acceptance of glazing SHGC and U | 22 | Owner | Glazing, cooling |
| RO-07 | Curb, dunnage and screen criteria | 22 | Structural engineer | Roofing, cooling |
| GL-08 | Curtain wall performance spec and mock-up | 24 | Architect | Glazing |
| ME-09 | Condenser water and remote cooling routing | 24 | MEP engineer | Cooling |

An item on this list is not a schedule excuse by itself. A trade that is blocked should say which item
blocks it, which is why the reference numbers above are used in trade correspondence.

## 9. Document control

| Revision | Date | Change |
| --- | --- | --- |
| 0 | 2026-12-15 | Issued with the owner program Rev 3 for preconstruction procurement |

Issued by Halstead & Pike Architects. Questions to Dana Whitfield AIA, Project Architect.
`;

interface DirectoryEntry {
  tradeCode: string;
  tradeName: string;
  packageCodes: string;
  company: string;
  contactName: string;
  contactTitle: string;
  email: string;
  phone: string;
  city: string;
  relationship: string;
  status: "approved" | "pending";
  notes: string;
}

const directory: DirectoryEntry[] = [
  { tradeCode: "steel-a", tradeName: "Structural steel - mill and fabrication", packageCodes: "steel",
    company: "Kestrel Iron Works LLC", contactName: "Dale Brannigan", contactTitle: "Chief Estimator",
    email: "kingparamount101+steel-a@gmail.com", phone: "(970) 555-0142", city: "Delta, Colorado",
    relationship: "Preferred, 6 jobs since 2021", status: "approved",
    notes: "AISC certified fabrication; supply and fabricate, erection by others" },
  { tradeCode: "steel-b", tradeName: "Structural steel - fabrication and erection", packageCodes: "steel",
    company: "Ridgeline Steel Fabricators", contactName: "Priya Raman", contactTitle: "Preconstruction Lead",
    email: "kingparamount101+steel-b@gmail.com", phone: "(303) 555-0188", city: "Arvada, Colorado",
    relationship: "Approved alternate, 2 jobs since 2024", status: "approved",
    notes: "AISC certified; fabricate and erect including connection design" },
  { tradeCode: "mech", tradeName: "Mechanical and cooling equipment", packageCodes: "cooling",
    company: "Coldwater Mechanical Systems", contactName: "Tomas Reyes", contactTitle: "Estimating Manager",
    email: "kingparamount101+mech@gmail.com", phone: "(720) 555-0119", city: "Lakewood, Colorado",
    relationship: "Preferred, 9 jobs since 2019", status: "approved",
    notes: "Equipment and installation of rooftop units and chilled water plant" },
  { tradeCode: "elec", tradeName: "Electrical and switchgear", packageCodes: "switchgear",
    company: "Loomis Electric and Switchgear", contactName: "Greta Sollen", contactTitle: "Senior Estimator",
    email: "kingparamount101+elec@gmail.com", phone: "(303) 555-0177", city: "Denver, Colorado",
    relationship: "Preferred, 7 jobs since 2020", status: "approved",
    notes: "Service, switchgear, distribution and lighting; generator by separate vendor" },
  { tradeCode: "roof", tradeName: "Roofing and envelope", packageCodes: "roofing",
    company: "Northpeak Roofing and Envelope", contactName: "Marcus Delisle", contactTitle: "Director of Estimating",
    email: "kingparamount101+roof@gmail.com", phone: "(970) 555-0165", city: "Silverthorne, Colorado",
    relationship: "Preferred, 4 jobs since 2022", status: "approved",
    notes: "TPO and modified bitumen; 30-year manufacturer warranty programs" },
  { tradeCode: "glaze", tradeName: "Curtain wall and glazing", packageCodes: "glazing",
    company: "Vireo Glazing Systems", contactName: "Anita Cho", contactTitle: "Preconstruction Manager",
    email: "kingparamount101+glaze@gmail.com", phone: "(720) 555-0134", city: "Boulder, Colorado",
    relationship: "Approved, 3 jobs since 2023", status: "approved",
    notes: "Unitized and stick-built curtain wall; delegated design in house" },
  { tradeCode: "rebar", tradeName: "Reinforcing steel", packageCodes: "foundations",
    company: "Sable Rebar and Post-Tension", contactName: "Owen Petit", contactTitle: "Estimating",
    email: "kingparamount101+rebar@gmail.com", phone: "(303) 555-0191", city: "Commerce City, Colorado",
    relationship: "Prospect, insurance certificate outstanding", status: "pending",
    notes: "Not eligible for outreach until the certificate of insurance and the W-9 are on file" },
];

function csvCell(value: string) {
  return /[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value;
}

/** The owner program's package table, generated from the same rows the schedule dates come from. */
function packageProgramTable() {
  return ["| Package | Scope | Required on site | Depends on |", "| --- | --- | --- | --- |",
    ...packages.map((item) => `| ${item.code} | ${item.scope} | week ${item.needByWeek} (${weekDate(item.needByWeek)}) | `
      + `${item.dependsOn || "-"} |`)].join("\n");
}

function scheduleCsv() {
  const header = ["row_type", "id", "name", "phase", "project_week", "date", "procurement_start_week",
    "procurement_start_date", "required_on_site_week", "required_on_site_date", "install_complete_week",
    "depends_on", "lead_basis", "note"];
  const rows = [
    ...[...milestones].sort((a, b) => a.week - b.week).map((milestone) => ["milestone", milestone.id, milestone.name, milestone.phase,
      String(milestone.week), weekDate(milestone.week), "", "", "", "", "", "", "", milestone.note]),
    ...packages.map((item) => ["package", item.code, item.name, item.phase,
      "", "", String(item.procurementStartWeek), weekDate(item.procurementStartWeek), String(item.needByWeek),
      weekDate(item.needByWeek), String(item.installCompleteWeek), item.dependsOn, item.leadBasis, item.note]),
  ];
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

function scheduleLines(): DocumentLine[] {
  const milestoneRows = [...milestones].sort((a, b) => a.week - b.week).map((milestone) =>
    `${milestone.id.padEnd(5)}${String(milestone.week).padStart(3)}  ${weekDate(milestone.week)}  ${milestone.name}`);
  const packageHeader = `${"CODE".padEnd(11)}${"NEED".padStart(4)}  ${"ON SITE".padEnd(10)}  `
    + `${"START".padStart(5)}  ${"LEAD".padStart(4)}  ${"INSTALL BY".padEnd(10)}  DEPENDS`;
  const packageRows = packages.map((item) =>
    `${item.code.padEnd(11)}${String(item.needByWeek).padStart(4)}  ${weekDate(item.needByWeek).padEnd(10)}  `
    + `${String(item.procurementStartWeek).padStart(5)}  ${String(item.leadWeeks).padStart(4)}  `
    + `${weekDate(item.installCompleteWeek).padEnd(10)}  ${item.dependsOn || "-"}`);
  return [...markdownLines(`# Preliminary Milestone Schedule
## Summit Office Development: Base Building Shell and Core

> SRD-2614-SCH-001 | Revision A | Issued 2026-12-15 | Milestones and package required-on-site dates

## Schedule basis

Project week 1 is the week of Monday 4 January 2027, the owner's notice to proceed. A week runs Monday
to Sunday. Every date below is the Monday of that project week. Weeks and dates are owner requirements
and targets, not commitments by any trade. Durations between milestones include the work of every trade
in that phase and assume one tower crane.

## Milestones
`),
  { kind: "mono", text: "ID     WK  MONDAY      MILESTONE" },
  ...milestoneRows.map((text) => ({ kind: "mono" as const, text })),
  { kind: "spacer" },
  ...markdownLines(`## Package procurement requirements

Required-on-site is the week the package's material must be at the site. Start is the week the package
procurement must begin, and lead is the duration assumed from that start to delivery, so start plus lead
gives the forecast week. Depends on names the package whose status gates this one. A package with no
dependency starts from its own design readiness.
`),
  { kind: "mono", text: packageHeader },
  { kind: "mono", text: "-".repeat(packageHeader.length) },
  ...packageRows.map((text) => ({ kind: "mono" as const, text })),
  { kind: "spacer" },
  ...markdownLines(`## Basis notes

- The steel lead assumes mill order and fabrication after approved shop drawings. Mill rolling positions
  are the constraint, not fabrication shop hours.
- Roofing follows the steel over Levels 1-5 for the podium and terrace roofs. The main roof follows
  topping out.
- Cooling equipment is selected after the cooling load is released. The rooftop units set the roof curbs.
- Switchgear is linked to cooling: the continuous bus rating follows the confirmed mechanical loads and
  the utility fault current letter.
- Glazing depends on steel for anchor and embed locations and on the owner's acceptance of the curtain
  wall performance values.
- The schedule contains no float allowance. Any lead-time change is reported as exposure against the
  required-on-site week rather than absorbed.
`),
  ];
}

/** The subject the architecture firm sends, and the line the admission rule routes on. */
const projectSubject = "Summit Office Development SUM-104: schematic design package for procurement";

/**
 * The whole message, as one file: the subject on the first line, the body after it. The body carries no
 * package table — the packages are read from the attached documents — and stays inside the 4096-byte bound
 * the intake applies.
 */
function projectEmail() {
  return `Subject: ${projectSubject}

Dana Whitfield, Halstead & Pike Architects
16 December 2026

Morgan,

Summit Ridge Development has released the schematic design package for the Summit Office Development,
and Cordelia asked us to get it to you now rather than after the design development set. The owner wants
to know what the procurement exposure looks like against the preliminary schedule before we develop the
design any further.

Project name: Summit Office Development
Job reference: SUM-104
Location: 1180 Kestrel Parkway, Summit Ridge, Colorado
Project phase: Schematic design, about 60 percent complete

It is a nine-storey office building over two levels of below-grade parking: 239,600 square feet above
grade and 93,600 below, with a cast-in-place parking structure and a structural steel tower above Level 1.
Phase 1 is Levels 1 to 5 and the podium, and Phase 2 is Levels 6 to 9 and the penthouse.

I am sending three documents. "SRD-2614-PGM-003 Rev 3, Owner Project Program and Milestone Requirements"
sets out the uses, the floor areas, the phasing and the owner's target milestones, and it lists the
packages the owner expects to procure with the week each one is needed on site. "HPA-2614-SD-100 Rev 0,
Schematic Design Narrative and Outline Specification" is my narrative: the structural, mechanical,
electrical, roofing and glazing design intent, how mature each discipline actually is, and the
information we still owe you. "SRD-2614-SCH-001 Rev A, Preliminary Milestone Schedule" carries the dates
both ways, as project weeks counted from the notice to proceed in the week of Monday 4 January 2027 and
as the Monday of that week.

The dates that matter most are these. The owner needs structural steel on site in week 48, which is
Monday 29 November 2027. The low roofs have to be dry in early 2028 so Levels 1 to 5 can be closed up
before the summer. Phase 1 shell and core has to be complete on 1 September 2028, Phase 2 on 1 November
2028, and the whole job closed out by 15 December 2028.

Two questions, please. First, for any package you carry where that required-on-site week looks
impossible, tell us what would have to change, whether that is a different mill, a different sequence or a
cost premium. Second, tell us which single outstanding design item is actually holding your release, so we
know what to chase first. An indicative price is welcome where you can give one without a full takeoff, but
nobody is being asked to bid: the design is not developed enough for that and the owner knows it.

The owner's program is firm on those milestone dates, so please do not soften them in your reply.

Please reply by 23 December 2026 to Breakwater preconstruction.

Dana Whitfield AIA
Project Architect, Halstead & Pike Architects
`;
}

function tradeDirectoryCsv() {
  const header = ["trade_code", "trade_name", "package_codes", "company", "contact_name", "contact_title",
    "email", "phone", "city", "relationship", "status", "notes"];
  return [header, ...directory.map((entry) => [entry.tradeCode, entry.tradeName, entry.packageCodes,
    entry.company, entry.contactName, entry.contactTitle, entry.email, entry.phone, entry.city,
    entry.relationship, entry.status, entry.notes])].map((row) => row.map(csvCell).join(",")).join("\n") + "\n";
}

const outputs = join(import.meta.dirname, "..", "docs", "demo", "summit");

function write(name: string, bytes: Buffer | string) {
  mkdirSync(outputs, { recursive: true });
  writeFileSync(join(outputs, name), bytes);
  const buffer = typeof bytes === "string" ? Buffer.from(bytes) : bytes;
  return { name, bytes: buffer.length, sha256: createHash("sha256").update(buffer).digest("hex").slice(0, 12) };
}

async function main() {
  const email = projectEmail();
  const [subjectLine, ...bodyLines] = email.split("\n\n");
  const body = bodyLines.join("\n\n");
  if (subjectLine !== `Subject: ${projectSubject}`) throw new Error("The project email must open with its subject");
  if (!projectSubject.includes("SUM-104") || !projectSubject.includes("Summit Office Development")) {
    throw new Error("The subject must carry the job id and the project name");
  }
  if (Buffer.byteLength(body) > 4_096) throw new Error("The project email body must fit in 4096 bytes");
  if (readBodyPackageTable(body).state !== "not_read") {
    throw new Error("The project email must read as prose: the packages come from the attached documents");
  }
  for (const item of packages) {
    const row = `| ${item.code} | ${item.scope} | week ${item.needByWeek} (${weekDate(item.needByWeek)}) | `;
    if (!ownerProgram.includes(row)) throw new Error(`The owner program must state ${item.code} week ${item.needByWeek}`);
  }
  const written = [
    write("owner-program.md", ownerProgram),
    write("owner-program.pdf", textDocument({
      header: "Summit Office Development - Owner Project Program SRD-2614-PGM-003 Rev 3",
      footer: "Summit Ridge Development LLC - issued 2026-12-11 - program, not a construction document",
      lines: markdownLines(ownerProgram),
    })),
    write("architect-schematic-design.pdf", textDocument({
      header: "Summit Office Development - Schematic Design Narrative HPA-2614-SD-100 Rev 0",
      footer: "Halstead & Pike Architects - issued 2026-12-15 - not a construction document",
      lines: markdownLines(architectNarrative),
    })),
    write("milestone-schedule.csv", scheduleCsv()),
    write("milestone-schedule.pdf", textDocument({
      header: "Summit Office Development - Preliminary Milestone Schedule SRD-2614-SCH-001 Rev A",
      footer: "Project week 1 is the week of 2027-01-04 - owner requirements, not trade commitments",
      lines: scheduleLines(),
    })),
    write("trade-directory.csv", tradeDirectoryCsv()),
    write("project-email.txt", email),
  ];
  console.log(`\n${projectName} (${jobReference})`);
  for (const file of written) console.log(`${file.name.padEnd(34)} ${String(file.bytes).padStart(7)} bytes  ${file.sha256}`);
  for (const name of ["owner-program.pdf", "architect-schematic-design.pdf", "milestone-schedule.pdf"]) {
    const read = await readAttachmentText({ mimeType: "application/pdf",
      bytes: readFileSync(join(outputs, name)) });
    if (read.state !== "text_read") throw new Error(`${name} did not read back: ${read.state}`);
    console.log(`${name.padEnd(34)} reads back as ${read.text.length} characters of text`);
  }
}

await main();
