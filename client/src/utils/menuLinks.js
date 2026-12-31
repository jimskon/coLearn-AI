/** The pages outside a class that this user may open. */
export function menuLinks(user) {
  const guest = Boolean(user?.demo_mode);
  const staff = ['root', 'creator', 'instructor'].includes(user?.role) && !guest;
  const author = ['root', 'creator'].includes(user?.role) && !guest;
  return [
    staff && { to: '/manage-courses', label: 'Manage Instances' },
    author && { to: '/manage-classes', label: 'Manage Classes' },
    staff && { to: '/research', label: 'Research' },
    user?.role === 'root' && { to: '/admin/users', label: 'Users' },
    user?.role === 'root' && { to: '/admin/logs', label: 'Log' },
    user?.role === 'root' && { to: '/admin/statistics', label: 'Statistics' },
    { to: '/dashboard', label: 'Old dashboard' },
  ].filter(Boolean);
}
