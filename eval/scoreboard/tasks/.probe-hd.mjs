import { Window } from "happy-dom";
const w = new Window({ url: "http://localhost/" });
w.document.write('<!doctype html><html><body><ul id="l"></ul><input id="i" value="3"><button id="b">x</button></body></html>');
w.eval('document.getElementById("b").addEventListener("click",()=>{const li=document.createElement("li");li.textContent="hi"+document.getElementById("i").value;document.getElementById("l").appendChild(li)})');
const i = w.document.getElementById("i"); i.value = "7"; i.dispatchEvent(new w.Event("input", { bubbles: true }));
w.document.getElementById("b").click();
console.log(w.document.getElementById("l").innerHTML);
try { w.eval("throw new Error('boom')"); } catch (e) { console.log("caught", e.message); }
await w.happyDOM.close();
