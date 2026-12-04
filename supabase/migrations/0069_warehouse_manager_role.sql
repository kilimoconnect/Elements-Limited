-- =========================================================================
-- Elements ERP - Migration 0069: the Storekeeper role is called
-- Warehouse Manager. Only the name shown changes; the role code
-- (STOREKEEPER), its permissions and its users stay the same.
-- =========================================================================

update public.roles set name = 'Warehouse Manager',
  description = 'Runs the warehouse: confirms loading of transfer trucks, receives goods, stock movements and inventory.'
 where code = 'STOREKEEPER';
