export default {
  id: 'catalog.order',
  title: 'Place an order and verify the committed items',
  execute: (project, i) => project.write(i),
};
