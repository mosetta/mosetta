export default {
  id: 'catalog.contended-order',
  title: 'Place every order against the same pair of products and verify stock',
  execute: (project, i) => project.write(i, { hot: true }),
};
