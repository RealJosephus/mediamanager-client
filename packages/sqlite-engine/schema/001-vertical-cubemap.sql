ALTER TABLE headset_layout RENAME TO headset_layout_v0;
CREATE TABLE headset_layout (
    document TEXT PRIMARY KEY NOT NULL CHECK (length(document) > 0),
    projection TEXT NOT NULL CHECK (projection IN ('flat', 'cylinder', '180', '360', 'fisheye', 'cubemap', 'eac', 'cubemap-1x6')),
    packing TEXT NOT NULL CHECK (packing IN ('mono', 'full-sbs', 'half-sbs', 'full-tab', 'half-tab')),
    swap_eyes INTEGER NOT NULL CHECK (swap_eyes IN (0, 1)),
    lens_degrees INTEGER CHECK (lens_degrees BETWEEN 180 AND 220),
    convergence_degrees REAL NOT NULL CHECK (convergence_degrees BETWEEN -2 AND 2)
) WITHOUT ROWID;
INSERT INTO headset_layout (document, projection, packing, swap_eyes, lens_degrees, convergence_degrees)
    SELECT document, projection, packing, swap_eyes, lens_degrees, convergence_degrees FROM headset_layout_v0;
DROP TABLE headset_layout_v0;
PRAGMA user_version = 1;
