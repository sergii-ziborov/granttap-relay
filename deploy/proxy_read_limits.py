"""Exercise read isolation with real TLS requests and an occupied loopback upstream."""
import concurrent.futures
import http.client
import queue
import threading


class ReadLimitChecks:
    def test_body_rejected_on_read_before_proxy(self):
        owner = self.relay.credentials[0]
        query = "?room=" + "c" * 32
        for path in ("/health", "/task-jobs/withbody" + query + "&metadata=1", "/push/status" + query):
            for size, chunked in [(1, False), (16_384, False), (1, True)]:
                before = self.relay.hits
                conn = http.client.HTTPSConnection("127.0.0.1", self.port, context=self.context, timeout=3)
                try:
                    body = [b"x"] if chunked else b"x" * size
                    conn.request("GET", path, body=body, encode_chunked=chunked,
                                 headers={"Host": "relay.granttap.com", **owner})
                    reply = conn.getresponse()
                    reply.read()
                    self.assertIn(reply.status, (403, 413, 429), path)
                    self.assertIsNone(reply.headers.get("X-Origin"))
                    self.assertEqual(self.relay.hits, before)
                finally:
                    conn.close()
            self.forwarded(path, headers={**owner, "Content-Length": "0"})

    def test_four_parallel_reads_leave_four_slots_for_mutations(self):
        owner = self.relay.credentials[0]
        query = "?room=" + "d" * 32 + "&metadata=1"
        entered, release = queue.Queue(), threading.Event()
        self.relay.hold = (entered, release)
        task = "/task-jobs/somejob0"
        waiting = []
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            def held(path, method):
                headers = {**owner, "X-Fixture-Hold": "1"}
                waiting.append(pool.submit(self.request, path + query, method, headers))
                self.assertEqual(entered.get(timeout=1.5), method)
            try:
                for n in range(4):
                    held(task + str(n), "GET")
                for path in (task + "4", "/task-jobs", "/task-resources/reader001"):
                    before = self.relay.hits
                    status, headers = self.request(path + query, headers=owner)
                    self.assertEqual(status, 429)
                    self.assertEqual(headers.get("Retry-After"), "5")
                    self.assertEqual(self.relay.hits, before)
                for path, method in [(task, "PUT"), (task + "/claim", "POST"),
                                     (task + "/finish", "POST"), (task, "DELETE")]:
                    held(path, method)
                self.assertEqual(self.request(task + "5" + query, "PUT", owner)[0], 429)
            finally:
                release.set()
                self.relay.hold = None
            self.assertEqual([item.result()[0] for item in waiting], [200] * 8)
        self.forwarded(task + "6" + query, headers=owner)

    def test_receipts_and_full_recovery_have_independent_budgets(self):
        owner = self.relay.credentials[0]
        job = "/task-jobs/checkbody?room=" + "e" * 32
        for _ in range(3):
            self.forwarded(job, headers=owner)
        before = self.relay.hits
        status, response = self.request(job, headers=owner)
        self.assertEqual((status, response.get("Retry-After")), (429, "5"))
        self.assertEqual(before, self.relay.hits)
        self.forwarded(job + "&metadata=1", headers=owner)
