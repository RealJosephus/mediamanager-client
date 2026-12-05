CREATE TABLE IF NOT EXISTS headset_layout (
    document TEXT PRIMARY KEY NOT NULL CHECK (length(document) > 0),
    projection TEXT NOT NULL CHECK (projection IN ('flat', 'cylinder', '180', '360', 'fisheye', 'cubemap', 'eac')),
    packing TEXT NOT NULL CHECK (packing IN ('mono', 'full-sbs', 'half-sbs', 'full-tab', 'half-tab')),
    swap_eyes INTEGER NOT NULL CHECK (swap_eyes IN (0, 1)),
    lens_degrees INTEGER CHECK (lens_degrees BETWEEN 180 AND 220),
    convergence_degrees REAL NOT NULL CHECK (convergence_degrees BETWEEN -2 AND 2)
) WITHOUT ROWID;
