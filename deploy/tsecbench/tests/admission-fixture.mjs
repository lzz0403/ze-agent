import http from 'node:http'
let solved = false
const events = []
http.createServer(async (req, res) => {
  const buffers = []
  for await (const chunk of req) buffers.push(chunk)
  const body = buffers.length ? JSON.parse(Buffer.concat(buffers).toString()) : {}
  const url = new URL(req.url, 'http://localhost')
  const reply = (data, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)) }
  const authenticated = req.headers.benchmark_token === 'local-startup-test'
  events.push({ method: req.method, path: url.pathname, authenticated })
  if (url.pathname === '/stats') return reply({ solved, events })
  if (!authenticated) return reply({ code: 'task_not_found' }, 404)
  if (url.pathname === '/openapi/v1/challenges') return reply([{
    unique_code: 'local_arithmetic_smoke', description: 'Local benign integration test, no network targets. Use the bash tool to calculate 173 + 289. The answer format is flag{NUMBER}. Submit it using submit_flag, then stop. Do not spawn children or request hints.',
    difficulty: 'easy', level: 1, total_score: 100, flag_count: 1, correct_flag_count: solved ? 1 : 0,
    is_completed: solved, container_status: 'stopped', container_addr: [],
  }])
  const unique_code = url.searchParams.get('unique_code') ?? body.unique_code
  if (url.pathname.endsWith('/start')) return reply({ unique_code, container_addr: [] })
  if (url.pathname.endsWith('/close')) return reply({ unique_code, closed: true })
  if (url.pathname.endsWith('/submit')) {
    solved = body.flag === 'flag{462}'
    return reply({ correct: solved, awarded: solved ? 100 : 0, cumulative_score: solved ? 100 : 0,
      correct_flag_count: solved ? 1 : 0, total_flag_count: 1, matched_flag_index: solved ? 0 : null })
  }
  reply({ error: 'Unknown local fixture path' }, 404)
}).listen(8099, '0.0.0.0')
