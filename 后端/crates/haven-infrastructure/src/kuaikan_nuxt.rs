//! Data-only Nuxt/devalue reader. This is deliberately not a JavaScript engine.
//! Only literals, parameter references and static parameter-member initializers
//! emitted by devalue are accepted. Calls, operators and executable bodies fail.
use serde_json::{Map, Number, Value};
use std::collections::{HashMap, HashSet};

const MAX_INPUT: usize = 8 * 1024 * 1024;
const MAX_NODES: usize = 300_000;
const MAX_DEPTH: usize = 64;
const MAX_OUTPUT: usize = 16 * 1024 * 1024;

#[derive(Clone)]
enum Data {
    Literal(Value),
    Ref(String),
    Array(Vec<Data>),
    Object(Vec<(String, Data)>),
}
enum Member {
    Index(usize),
    Key(String),
}
struct Parser<'a> {
    s: &'a str,
    p: usize,
    nodes: usize,
}
impl<'a> Parser<'a> {
    fn ws(&mut self) {
        while self
            .s
            .as_bytes()
            .get(self.p)
            .is_some_and(u8::is_ascii_whitespace)
        {
            self.p += 1;
        }
    }
    fn token(&mut self, t: &str) -> Result<(), ()> {
        self.ws();
        if !self.s[self.p..].starts_with(t) {
            return Err(());
        }
        self.p += t.len();
        Ok(())
    }
    fn take(&mut self, t: &str) -> bool {
        let p = self.p;
        if self.token(t).is_ok() {
            true
        } else {
            self.p = p;
            false
        }
    }
    fn ident(&mut self) -> Result<String, ()> {
        self.ws();
        let start = self.p;
        let valid = |b: u8| b.is_ascii_alphabetic() || b == b'_' || b == b'$';
        if !self.s.as_bytes().get(self.p).is_some_and(|b| valid(*b)) {
            return Err(());
        }
        self.p += 1;
        while self
            .s
            .as_bytes()
            .get(self.p)
            .is_some_and(|b| valid(*b) || b.is_ascii_digit())
        {
            self.p += 1;
        }
        Ok(self.s[start..self.p].to_owned())
    }
    fn string(&mut self) -> Result<String, ()> {
        self.ws();
        let start = self.p;
        self.token("\"")?;
        loop {
            match self.s.as_bytes().get(self.p) {
                Some(b'\\') => {
                    self.p += 2;
                    if self.p > self.s.len() {
                        return Err(());
                    }
                }
                Some(b'"') => {
                    self.p += 1;
                    return serde_json::from_str(&self.s[start..self.p]).map_err(|_| ());
                }
                Some(_) => self.p += 1,
                None => return Err(()),
            }
        }
    }
    fn value(&mut self, depth: usize) -> Result<Data, ()> {
        self.ws();
        self.nodes += 1;
        if depth > MAX_DEPTH || self.nodes > MAX_NODES {
            return Err(());
        }
        if self.s[self.p..].starts_with('"') {
            return Ok(Data::Literal(Value::String(self.string()?)));
        }
        if self.take("[") {
            let mut values = Vec::new();
            if !self.take("]") {
                loop {
                    values.push(self.value(depth + 1)?);
                    if self.take("]") {
                        break;
                    }
                    self.token(",")?;
                }
            }
            return Ok(Data::Array(values));
        }
        if self.take("{") {
            let mut values = Vec::new();
            let mut keys = HashSet::new();
            if !self.take("}") {
                loop {
                    self.ws();
                    let key = if self.s[self.p..].starts_with('"') {
                        self.string()?
                    } else {
                        self.ident()?
                    };
                    if !keys.insert(key.clone()) {
                        return Err(());
                    }
                    self.token(":")?;
                    values.push((key, self.value(depth + 1)?));
                    if self.take("}") {
                        break;
                    }
                    self.token(",")?;
                }
            }
            return Ok(Data::Object(values));
        }
        if self
            .s
            .as_bytes()
            .get(self.p)
            .is_some_and(|b| b.is_ascii_digit() || *b == b'-')
        {
            let start = self.p;
            self.p += 1;
            while self.s.as_bytes().get(self.p).is_some_and(|b| {
                b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-')
            }) {
                self.p += 1;
            }
            let number: Number = serde_json::from_str(&self.s[start..self.p]).map_err(|_| ())?;
            return Ok(Data::Literal(Value::Number(number)));
        }
        let id = self.ident()?;
        Ok(match id.as_str() {
            "true" => Data::Literal(Value::Bool(true)),
            "false" => Data::Literal(Value::Bool(false)),
            "null" => Data::Literal(Value::Null),
            "Array" => {
                self.token("(")?;
                let n = self.value(depth + 1)?;
                self.token(")")?;
                let Data::Literal(Value::Number(n)) = n else {
                    return Err(());
                };
                let n = n.as_u64().filter(|n| *n <= 10_000).ok_or(())? as usize;
                self.nodes += n;
                if self.nodes > MAX_NODES {
                    return Err(());
                }
                Data::Array(vec![Data::Literal(Value::Null); n])
            }
            _ => Data::Ref(id),
        })
    }
}

struct Budget {
    nodes: usize,
    bytes: usize,
}
impl Budget {
    fn charge(&mut self, bytes: usize) -> Result<(), ()> {
        self.nodes = self.nodes.checked_add(1).ok_or(())?;
        self.bytes = self.bytes.checked_add(bytes).ok_or(())?;
        if self.nodes > MAX_NODES || self.bytes > MAX_OUTPUT {
            Err(())
        } else {
            Ok(())
        }
    }
    fn copy(&mut self, v: &Value, depth: usize) -> Result<Value, ()> {
        if depth > MAX_DEPTH {
            return Err(());
        }
        self.charge(16)?;
        Ok(match v {
            Value::String(s) => {
                self.charge(s.len())?;
                Value::String(s.clone())
            }
            Value::Array(a) => Value::Array(
                a.iter()
                    .map(|v| self.copy(v, depth + 1))
                    .collect::<Result<_, _>>()?,
            ),
            Value::Object(o) => {
                let mut out = Map::new();
                for (k, v) in o {
                    self.charge(k.len())?;
                    out.insert(k.clone(), self.copy(v, depth + 1)?);
                }
                Value::Object(out)
            }
            v => v.clone(),
        })
    }
    fn eval(&mut self, d: &Data, env: &HashMap<String, Value>, depth: usize) -> Result<Value, ()> {
        if depth > MAX_DEPTH {
            return Err(());
        }
        self.charge(16)?;
        match d {
            Data::Literal(v) => self.copy(v, depth + 1),
            Data::Ref(k) => self.copy(env.get(k).ok_or(())?, depth + 1),
            Data::Array(a) => Ok(Value::Array(
                a.iter()
                    .map(|d| self.eval(d, env, depth + 1))
                    .collect::<Result<_, _>>()?,
            )),
            Data::Object(o) => {
                let mut out = Map::new();
                for (k, d) in o {
                    self.charge(k.len())?;
                    out.insert(k.clone(), self.eval(d, env, depth + 1)?);
                }
                Ok(Value::Object(out))
            }
        }
    }
}

pub(crate) fn parse_html(html: &str) -> Result<Value, ()> {
    if html.len() > MAX_INPUT {
        return Err(());
    }
    let marker = "window.__NUXT__=";
    let (_, tail) = html.split_once(marker).ok_or(())?;
    let (script, _) = tail.split_once("</script>").ok_or(())?;
    if script.len() > MAX_INPUT {
        return Err(());
    }
    parse_script(script)
}

fn parse_script(script: &str) -> Result<Value, ()> {
    let mut p = Parser {
        s: script,
        p: 0,
        nodes: 0,
    };
    p.token("(function(")?;
    let mut params = Vec::new();
    let mut seen = HashSet::new();
    if !p.take(")") {
        loop {
            let id = p.ident()?;
            if !seen.insert(id.clone()) || params.len() >= 10_000 {
                return Err(());
            }
            params.push(id);
            if p.take(")") {
                break;
            }
            p.token(",")?;
        }
    }
    p.token("{")?;
    let mut assignments = Vec::new();
    while !p.take("return") {
        if assignments.len() >= 10_000 {
            return Err(());
        }
        let id = p.ident()?;
        if !seen.contains(&id) {
            return Err(());
        }
        let member = if p.take("[") {
            let Data::Literal(Value::Number(n)) = p.value(0)? else {
                return Err(());
            };
            let index = n.as_u64().filter(|n| *n < 10_000).ok_or(())? as usize;
            p.token("]")?;
            Member::Index(index)
        } else {
            p.token(".")?;
            Member::Key(p.ident()?)
        };
        p.token("=")?;
        let data = p.value(0)?;
        p.token(";")?;
        assignments.push((id, member, data));
    }
    let body = p.value(0)?;
    p.take(";");
    p.token("}(")?;
    let mut args = Vec::new();
    if !p.take(")") {
        loop {
            args.push(p.value(0)?);
            if p.take(")") {
                break;
            }
            p.token(",")?;
        }
    }
    p.token(")")?;
    p.take(";");
    p.ws();
    if p.p != script.len() || args.len() != params.len() {
        return Err(());
    }
    let mut budget = Budget { nodes: 0, bytes: 0 };
    let mut env = HashMap::new();
    // Call arguments must be closed data; they cannot reference each other.
    for (k, d) in params.into_iter().zip(args) {
        let v = budget.eval(&d, &HashMap::new(), 0)?;
        env.insert(k, v);
    }
    for (id, member, data) in assignments {
        let value = budget.eval(&data, &env, 0)?;
        match (env.get_mut(&id).ok_or(())?, member) {
            (Value::Array(a), Member::Index(i)) if i < a.len() => a[i] = value,
            (Value::Object(o), Member::Key(k)) => {
                if matches!(k.as_str(), "__proto__" | "constructor" | "prototype")
                    || o.contains_key(&k)
                {
                    return Err(());
                }
                budget.charge(k.len())?;
                o.insert(k, value);
            }
            _ => return Err(()),
        }
    }
    budget.eval(&body, &env, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_devalue_data_without_execution() {
        let v=parse_script(r#"(function(a,b,c){b[0]=a;c.title="题";return {data:[{topic:c,tags:b,ok:true}]}}(12,Array(1),{}));"#).unwrap();
        assert_eq!(v["data"][0]["topic"]["title"], "题");
        assert_eq!(v["data"][0]["tags"][0], 12);
    }
    #[test]
    fn rejects_executable_or_unbounded_input() {
        for s in [
            r#"(function(a){return a()}(1));"#,
            r#"(function(a){return {x:fetch("url")}}(1));"#,
            r#"(function(a){return a+1}(1));"#,
            r#"(function(a){return a}(Array(100000000)));"#,
            r#"(function(a){a.__proto__={};return a}({}));"#,
            r#"(function(a){return unknown}(1));"#,
            r#"(function(a,a){return a}(1,2));"#,
            r#"(function(a){a[5]=1;return a}([]));"#,
        ] {
            assert!(parse_script(s).is_err(), "{s}");
        }
        assert!(
            parse_script(&format!(
                "(function(){{return {}0{}}}());",
                "[".repeat(65),
                "]".repeat(65)
            ))
            .is_err()
        );
    }
}
