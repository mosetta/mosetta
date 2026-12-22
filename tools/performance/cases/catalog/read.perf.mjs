export default {
  id: 'catalog.read',
  title: 'Filter the catalog and aggregate orders',
  execute: (project, i) => project.read(i),
};
