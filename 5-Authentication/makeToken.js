const jwt = require("jsonwebtoken");

const SECRET = "Abhishek@#20245005";

const name = process.argv[2] || "Abhishek";

const token = jwt.sign(
    {name}, SECRET, {expiresIn:"2h"}
)
console.log(token);


// eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJuYW1lIjoiUmF2aSIsImlhdCI6MTc5NjQ1NjEwNCwiZXhwIjoxNzk2NDYzMzA0fQ.eFhefbNcnpFvP9Nw32_RNKi_05d0h2oFaBtoZrBCGQ8