import os
import importlib.util
spec = importlib.util.spec_from_file_location("m2m", os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "scripts", "m2m_extract.py"))
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
cases=[
 (None, None),
 ("", None),
 ("Hello, World!","Hello, World!"),
 ("<p>Hello</p><p>World</p>","Hello World"),
 ("<b>Bold</b> and <i>italic</i>","Bold and italic"),
 ("<ul><li>one</li><li>two</li></ul>","one two"),
 ("<div>a</div><div><span>b</span><em>c</em></div>","a b c"),
 ("<pre><code>x = 1\ncode</code></pre>","x = 1 code"),
 ("<a href=\"url\">link</a>","link"),
 ("<script>bad()</script>text","text"),
 ("<style>body{}</style>ok","ok"),
 ("&amp; &lt; &gt; &quot;","& < > \""),
 ("x < y && z","x < y && z"),
 ("A <div>b</div>","A b"),
 ("a<div>b</div>c","a b c"),
 ("<table><tr><td>1</td></tr></table>","1"),
 ('<img src="x" alt="pic">pic',"[pic] pic"),
 ("<br>x<br>y>","x y>"),
 ("<b class='c'>z</b>","z"),
 ("<div>one<div>two</div>","one two"),
 ("<p>line1<p>line2","line1 line2"),
 ("a &amp; b","a & b"),
 ("&amp;amp; x","&amp; x"),
 ("<script><script>",None),
 ("<script>x</script>",None),
 ("<script>",None),
 ("<script></script",None),
 ("text<script>hidden","text"),
 ("</script>text","text"),
 ("</script>",None),
 ("<div>ok<script>","ok"),
 ("ok</script>x","ok x"),
 ("<b>",None),
 ("<b>x</b","x"),
 ("text <script>leak","text"),
 ("a<script>hidden</script>b","a b"),
 ("<ul><li>a</li></ul><li>b</li>","a b"),
 ("<table><td>x</td><td>y</td></table>","x y"),
 ("<div>",None),
 ("<div></div>",None),
 ("  <p>  hi  </p>  ","hi"),
 ("<div>   </div>",None),
 ("a\t\tb","a b"),
 ("<div>a</div><div>  </div>","a"),
 ("a\nb","a b"),
 ("text with &amp;&amp;","text with &&"),
 ("&copy;","©"),
 ("<div>a <i>b</i> c</div>","a b c"),
 ("text<script>bad</script>text","text text"),
 ("a<script></script>","a"),
 ("ok<script></script>","ok"),
]
passed=failed=0
for i,(inp,exp) in enumerate(cases):
    r=m.extract(inp); got=r.get("text")
    ok = (got==exp)
    if ok: passed+=1
    else:
        failed+=1
        print(f"FAIL #{i} in={inp!r} got={got!r} exp={exp!r} html={r.get('html')!r}")
print(f"PASS {passed} FAIL {failed} of {len(cases)}")
