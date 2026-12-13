// The host checks palette approval and declared capabilities before starting this action.
export default {
  fetch() {
    return Response.json({ release: '2.0.0' });
  },
};
