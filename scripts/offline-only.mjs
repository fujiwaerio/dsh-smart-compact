// Loaded only in the child test CLI. Block any attempt to contact a model.
globalThis.fetch = async input => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.pathname.endsWith('/models'))
    return Response.json({
      object: 'list',
      data: [{ id: 'deepseek-v4-flash', object: 'model', owned_by: 'local' }],
    })
  process.stderr.write('OFFLINE_ONLY blocked model request\n')
  throw Error('OFFLINE_ONLY')
}
